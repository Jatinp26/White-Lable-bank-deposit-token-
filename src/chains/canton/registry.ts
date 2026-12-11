import { createHash } from "node:crypto";
import { CreatedEvent, DisclosedContract, LedgerClient, LedgerCommand } from "./ledgerClient.js";
import { fromDamlDecimal } from "./decimal.js";

export const TOKEN_STANDARD = {
  holding: "#splice-api-token-holding-v2:Splice.Api.Token.HoldingV2:Holding",
  transferFactory: "#splice-api-token-transfer-instruction-v2:Splice.Api.Token.TransferInstructionV2:TransferFactory",
  transferInstruction: "#splice-api-token-transfer-instruction-v2:Splice.Api.Token.TransferInstructionV2:TransferInstruction",
} as const;

export interface RegistryConfig {
  /** Package name of the registry DAR (daml/twdtd-deposit-token). */
  packageName: string;
  issuerParty: string;
  instrumentId: string;
  /** Must equal TwdTd.Types.keyPrefix. */
  keyPrefix: string;
}

export interface HoldingRow {
  cid: string;
  owner: string;
  accountId: string;
  amount: string;
  locked: boolean;
}

/** The view the issuer's registry API serves: every read is made as the instrument admin. */
export interface RegistryReader {
  readonly cfg: RegistryConfig;
  factory(): Promise<CreatedEvent>;
  state(): Promise<CreatedEvent>;
  shards(): Promise<CreatedEvent[]>;
  agreement(owner: string): Promise<CreatedEvent | undefined>;
  holdings(owner: string): Promise<HoldingRow[]>;
  receipt(instructionId: string): Promise<CreatedEvent | undefined>;
  mintRequest(instructionId: string): Promise<CreatedEvent | undefined>;
  pendingTransfer(instructionId: string): Promise<{ instruction: CreatedEvent; locked?: CreatedEvent } | undefined>;
}

export class LedgerRegistryReader implements RegistryReader {
  constructor(private readonly ledger: LedgerClient, readonly cfg: RegistryConfig) {}

  tid(module: string, entity: string): string {
    return `#${this.cfg.packageName}:TwdTd.${module}:${entity}`;
  }

  private async mine(module: string, entity: string, withBlob = false): Promise<CreatedEvent[]> {
    const rows = await this.ledger.activeContracts(this.cfg.issuerParty, { id: this.tid(module, entity), withBlob });
    return rows.filter((r) => r.createArgument?.inst?.admin === this.cfg.issuerParty && r.createArgument?.inst?.id === this.cfg.instrumentId);
  }

  private async single(module: string, entity: string): Promise<CreatedEvent> {
    const rows = await this.mine(module, entity, true);
    if (rows.length !== 1) throw new Error(`expected one ${entity} for ${this.cfg.instrumentId}, found ${rows.length}`);
    return rows[0];
  }

  factory() {
    return this.single("Registry", "TokenRegistry");
  }

  state() {
    return this.single("Config", "InstrumentState");
  }

  shards() {
    return this.mine("Supply", "SupplyShard", true);
  }

  async agreement(owner: string) {
    const rows = (await this.mine("Account", "AccountAgreement", true)).filter((r) => r.createArgument.owner === owner);
    return rows.find((r) => r.createArgument.status === "AS_Active") ?? rows[0];
  }

  async holdings(owner: string): Promise<HoldingRow[]> {
    const rows = await this.ledger.activeContracts(this.cfg.issuerParty, { id: TOKEN_STANDARD.holding, byInterface: true });
    const out: HoldingRow[] = [];
    for (const r of rows) {
      const v = r.interfaceViews?.[0]?.viewValue;
      if (!v || v.account?.owner !== owner || v.instrumentId?.admin !== this.cfg.issuerParty || v.instrumentId?.id !== this.cfg.instrumentId) continue;
      out.push({ cid: r.contractId, owner, accountId: v.account.id, amount: v.amount, locked: v.lock != null });
    }
    return out;
  }

  async receipt(instructionId: string) {
    return (await this.mine("Receipt", "SettlementReceipt")).find((r) => r.createArgument.instructionId === instructionId);
  }

  async mintRequest(instructionId: string) {
    return (await this.mine("Issuance", "MintRequest")).find((r) => r.createArgument.instructionId === instructionId);
  }

  async pendingTransfer(instructionId: string) {
    const key = this.cfg.keyPrefix + "instruction-id";
    const instruction = (await this.mine("TransferInstruction", "DepositTransferInstruction"))
      .find((r) => r.createArgument.transfer?.meta?.values?.[key] === instructionId);
    if (!instruction) return undefined;
    const locked = (await this.mine("Holding", "DepositHolding", true)).find((h) => h.contractId === instruction.createArgument.lockedHoldingCid);
    return { instruction, locked };
  }
}

export function disclose(ev: CreatedEvent): DisclosedContract {
  if (!ev.createdEventBlob || !ev.synchronizerId) throw new Error(`contract ${ev.contractId} was read without its created-event blob`);
  return { templateId: ev.templateId, contractId: ev.contractId, createdEventBlob: ev.createdEventBlob, synchronizerId: ev.synchronizerId };
}

const raw = fromDamlDecimal;

/** Largest-first selection over unlocked holdings. */
export function selectHoldings(rows: HoldingRow[], amount: string): string[] {
  const target = raw(amount);
  const sorted = rows.filter((h) => !h.locked).sort((a, b) => (raw(a.amount) === raw(b.amount) ? 0 : raw(a.amount) > raw(b.amount) ? -1 : 1));
  const picked: string[] = [];
  let total = 0n;
  for (const h of sorted) {
    if (total >= target) break;
    picked.push(h.cid);
    total += raw(h.amount);
  }
  if (total < target) throw new Error(`insufficient unlocked balance: ${amount} requested`);
  return picked;
}

/** Deterministic shard per instruction, so retries hit the same shard and load spreads across shards. */
export function pickShard(shards: CreatedEvent[], amount: string, instructionId: string, issuing: boolean): CreatedEvent {
  const sorted = [...shards].sort((a, b) => a.createArgument.shardId - b.createArgument.shardId);
  const fits = issuing ? sorted.filter((s) => raw(s.createArgument.limit) - raw(s.createArgument.issued) >= raw(amount)) : sorted;
  if (fits.length === 0) throw new Error("supply shard limit exceeded: no shard has headroom for this mint");
  const h = createHash("sha256").update(instructionId).digest();
  return fits[h.readUInt32BE(0) % fits.length];
}

export interface Plan {
  commands: LedgerCommand[];
  actAs: string[];
  disclosed: DisclosedContract[];
}

export class TwdTdPlanner {
  constructor(private readonly reg: RegistryReader, private readonly clock: () => Date = () => new Date()) {}

  private get cfg() {
    return this.reg.cfg;
  }

  private tid(module: string, entity: string) {
    return `#${this.cfg.packageName}:TwdTd.${module}:${entity}`;
  }

  private context(entries: Array<[string, string]>) {
    return { values: Object.fromEntries(entries.map(([k, cid]) => [this.cfg.keyPrefix + k, { tag: "AV_ContractId", value: cid }])) };
  }

  private window() {
    const now = this.clock().getTime();
    return { requestedAt: new Date(now - 5_000).toISOString(), executeBefore: new Date(now + 3_600_000).toISOString() };
  }

  private async activeAgreement(owner: string, role: string) {
    const ag = await this.reg.agreement(owner);
    if (!ag) throw new Error(`no account agreement (KYC) for ${role} ${owner}`);
    return ag;
  }

  mintRequestArgs(inst: unknown, owner: string, accountId: string, amount: string, instructionId: string) {
    return {
      inst, owner, accountId, amount, instructionId, coreBankingRef: `CBS-${instructionId}`,
      expiresAt: new Date(this.clock().getTime() + 3_600_000).toISOString(),
    };
  }

  /** Context ids for MintRequest_Approve, chosen by the checker's own node. */
  async mintApproval(owner: string, amount: string, instructionId: string) {
    const [state, shards, ag] = await Promise.all([this.reg.state(), this.reg.shards(), this.activeAgreement(owner, "receiver")]);
    const shard = pickShard(shards, amount, instructionId, true);
    return { inst: state.createArgument.inst, accountId: ag.createArgument.accountId as string, approve: { stateCid: state.contractId, shardCid: shard.contractId, agreementCid: ag.contractId } };
  }

  /** Maker and checker in one transaction: for external parties, each signs the same prepared transaction. */
  async mintCreateAndApprove(owner: string, amount: string, instructionId: string): Promise<Plan> {
    const m = await this.mintApproval(owner, amount, instructionId);
    return {
      actAs: [this.cfg.issuerParty, (m.inst as { riskControl: string }).riskControl],
      disclosed: [],
      commands: [{
        CreateAndExerciseCommand: {
          templateId: this.tid("Issuance", "MintRequest"),
          createArguments: this.mintRequestArgs(m.inst, owner, m.accountId, amount, instructionId),
          choice: "MintRequest_Approve",
          choiceArgument: m.approve,
        },
      }],
    };
  }

  async transfer(sender: string, receiver: string, amount: string, instructionId: string): Promise<Plan> {
    const [factory, state, sAg, rAg, holdings] = await Promise.all([
      this.reg.factory(), this.reg.state(), this.activeAgreement(sender, "sender"), this.activeAgreement(receiver, "receiver"), this.reg.holdings(sender),
    ]);
    const senderAccount = sAg.createArgument.accountId;
    const inputs = selectHoldings(holdings.filter((h) => h.accountId === senderAccount), amount);
    return {
      actAs: [sender],
      disclosed: [disclose(factory), disclose(state), disclose(rAg)],
      commands: [{
        ExerciseCommand: {
          templateId: TOKEN_STANDARD.transferFactory,
          contractId: factory.contractId,
          choice: "TransferFactory_Transfer",
          choiceArgument: {
            transfer: {
              sender: { owner: sender, provider: null, id: senderAccount },
              receiver: { owner: receiver, provider: null, id: rAg.createArgument.accountId },
              amount,
              instrumentId: { admin: this.cfg.issuerParty, id: this.cfg.instrumentId },
              ...this.window(),
              inputHoldingCids: inputs,
              meta: { values: { [this.cfg.keyPrefix + "instruction-id"]: instructionId } },
            },
            actors: [sender],
            extraArgs: {
              context: this.context([["instrument-state", state.contractId], ["sender-account", sAg.contractId], ["receiver-account", rAg.contractId]]),
              meta: { values: {} },
            },
          },
        },
      }],
    };
  }

  /** Owner and bank co-sign one transaction: burn, retire supply, receipt. */
  async redeem(owner: string, amount: string, instructionId: string): Promise<Plan> {
    const [factory, state, shards, ag, holdings] = await Promise.all([
      this.reg.factory(), this.reg.state(), this.reg.shards(), this.activeAgreement(owner, "owner"), this.reg.holdings(owner),
    ]);
    const accountId = ag.createArgument.accountId;
    const inputs = selectHoldings(holdings.filter((h) => h.accountId === accountId), amount);
    const shard = pickShard(shards, amount, instructionId, false);
    return {
      actAs: [owner, this.cfg.issuerParty],
      disclosed: [],
      commands: [{
        ExerciseCommand: {
          templateId: this.tid("Registry", "TokenRegistry"),
          contractId: factory.contractId,
          choice: "TokenRegistry_Redeem",
          choiceArgument: {
            owner, accountId, inputHoldingCids: inputs, amount, instructionId,
            coreBankingRef: `CBS-${instructionId}`,
            executeBefore: this.window().executeBefore,
            extraArgs: {
              context: this.context([["instrument-state", state.contractId], ["sender-account", ag.contractId], ["supply-shard", shard.contractId]]),
              meta: { values: {} },
            },
          },
        },
      }],
    };
  }

  /** Receiver accepts a pending offer: the sender's locked holding must be disclosed. */
  acceptPending(instructionCid: string, receiver: string, state: CreatedEvent, sAg: CreatedEvent, rAg: CreatedEvent, locked?: CreatedEvent): Plan {
    return {
      actAs: [receiver],
      disclosed: [disclose(state), disclose(sAg), ...(locked ? [disclose(locked)] : [])],
      commands: [{
        ExerciseCommand: {
          templateId: TOKEN_STANDARD.transferInstruction,
          contractId: instructionCid,
          choice: "TransferInstruction_Accept",
          choiceArgument: {
            actors: [receiver],
            extraArgs: {
              context: this.context([["instrument-state", state.contractId], ["sender-account", sAg.contractId], ["receiver-account", rAg.contractId]]),
              meta: { values: {} },
            },
          },
        },
      }],
    };
  }
}
