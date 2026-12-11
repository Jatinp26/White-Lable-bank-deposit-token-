import { AdapterStatus, CHAIN, ChainAdapter, INTENT, SignedInstruction, SubmitResult } from "../types.js";
import { LedgerApiError, LedgerClient, LedgerTransaction } from "./ledgerClient.js";
import { fromDamlDecimal, toDamlDecimal } from "./decimal.js";
import { ChainProfile } from "../profile.js";
import { SignerRoles, verifyCsi } from "../verify.js";
import { LedgerRegistryReader, RegistryConfig, RegistryReader, TwdTdPlanner } from "./registry.js";

export interface CantonLiveConfig {
  /** Relayer user: actAs the issuer and the bank's custody wallets. Never riskControl. */
  ledger: LedgerClient;
  /** Risk-control user (its own credentials, ideally its own participant): actAs riskControl only. */
  riskLedger: LedgerClient;
  riskParty: string;
  registry: RegistryConfig;
  ledgerUrl: string;
  profile: ChainProfile;
  signerRoles: SignerRoles;
  reader?: RegistryReader;
}

/**
 * CSI intents on the TWD-TD Token Standard registry (daml/twdtd-deposit-token):
 *   MINT_ONLY     -> MintRequest (relayer, issuer) then MintRequest_Approve (risk user, riskControl)
 *   BURN_AND_MINT -> TransferFactory_Transfer (sender), registry contracts by explicit disclosure
 *   BURN_ONLY     -> TokenRegistry_Redeem (owner + issuer co-sign)
 * Every instruction leaves a SettlementReceipt keyed by instructionId: the idempotency proof.
 */
export class CantonLiveAdapter implements ChainAdapter {
  readonly chain = CHAIN.CANTON;
  readonly mode = "live" as const;
  private readonly reader: RegistryReader;
  private readonly planner: TwdTdPlanner;
  private readonly executed = new Set<string>();

  constructor(private readonly cfg: CantonLiveConfig) {
    this.reader = cfg.reader ?? new LedgerRegistryReader(cfg.ledger, cfg.registry);
    this.planner = new TwdTdPlanner(this.reader);
  }

  async submit(i: SignedInstruction): Promise<SubmitResult> {
    const id = i.csi.instructionId;
    const existing = await this.reader.receipt(id);
    if (existing) return { chainRef: existing.contractId, alreadyExecuted: true };
    // Canton cannot check the bank's EIP-712 signature, so the relayer does before using its actAs rights.
    verifyCsi(i, this.cfg.profile, this.cfg.signerRoles);
    const amount = toDamlDecimal(i.csi.amount);
    let tx: LedgerTransaction;
    try {
      switch (i.csi.intent) {
        case INTENT.MINT_ONLY:
          tx = await this.mint(id, need(i.native.to, "to"), amount);
          break;
        case INTENT.BURN_AND_MINT:
          tx = await this.transfer(id, need(i.native.from, "from"), need(i.native.to, "to"), amount);
          break;
        case INTENT.BURN_ONLY:
          tx = await this.run(id, await this.planner.redeem(need(i.native.from, "from"), amount, id));
          break;
        default:
          throw new Error(`Unsupported intent ${i.csi.intent}`);
      }
    } catch (err) {
      if (err instanceof LedgerApiError && err.isDuplicate) {
        const receipt = await this.reader.receipt(id);
        if (receipt) return { chainRef: receipt.contractId, alreadyExecuted: true };
      }
      throw err;
    }
    this.executed.add(id);
    return { chainRef: tx.updateId };
  }

  private run(commandId: string, plan: { commands: any[]; actAs: string[]; disclosed: any[] }, ledger = this.cfg.ledger) {
    return ledger.submitAndWait({ commandId, actAs: plan.actAs, commands: plan.commands, disclosedContracts: plan.disclosed });
  }

  private async mint(id: string, owner: string, amount: string) {
    let request = await this.reader.mintRequest(id);
    if (!request) {
      const m = await this.planner.mintApproval(owner, amount, id);
      await this.cfg.ledger.submitAndWait({
        commandId: `${id}:request`,
        actAs: [this.cfg.registry.issuerParty],
        commands: [{ CreateCommand: { templateId: tid(this.cfg.registry, "Issuance", "MintRequest"), createArguments: this.planner.mintRequestArgs(m.inst, owner, m.accountId, amount, id) } }],
      });
      request = await this.reader.mintRequest(id);
      if (!request) throw new Error(`MintRequest ${id} not visible after creation`);
    }
    const m = await this.planner.mintApproval(owner, amount, id);
    return this.cfg.riskLedger.submitAndWait({
      commandId: `${id}:approve`,
      actAs: [this.cfg.riskParty],
      commands: [{ ExerciseCommand: { templateId: tid(this.cfg.registry, "Issuance", "MintRequest"), contractId: request.contractId, choice: "MintRequest_Approve", choiceArgument: m.approve } }],
    });
  }

  private async transfer(id: string, sender: string, receiver: string, amount: string) {
    const tx = await this.run(id, await this.planner.transfer(sender, receiver, amount, id));
    if (await this.reader.receipt(id)) return tx;
    const pending = await this.reader.pendingTransfer(id);
    if (!pending) return tx;
    const [state, sAg, rAg] = await Promise.all([this.reader.state(), this.reader.agreement(sender), this.reader.agreement(receiver)]);
    return this.run(`${id}:accept`, this.planner.acceptPending(pending.instruction.contractId, receiver, state, sAg!, rAg!, pending.locked));
  }

  async isExecuted(instructionId: string): Promise<boolean> {
    if (this.executed.has(instructionId)) return true;
    const found = (await this.reader.receipt(instructionId)) !== undefined;
    if (found) this.executed.add(instructionId);
    return found;
  }

  async totalSupply(): Promise<bigint> {
    return (await this.reader.shards()).reduce((a, s) => a + fromDamlDecimal(s.createArgument.issued), 0n);
  }

  async balanceOf(holder: string): Promise<bigint> {
    return (await this.reader.holdings(holder)).reduce((a, h) => a + fromDamlDecimal(h.amount), 0n);
  }

  async status(): Promise<AdapterStatus> {
    const network = `Canton · Token Standard V2 · ${this.cfg.ledgerUrl}`;
    try {
      const end = await this.cfg.ledger.ledgerEnd();
      return { chain: this.chain, mode: this.mode, network, height: String(end), healthy: true };
    } catch (e) {
      return { chain: this.chain, mode: this.mode, network, height: "-", healthy: false, detail: String(e) };
    }
  }
}

function tid(r: RegistryConfig, module: string, entity: string) {
  return `#${r.packageName}:TwdTd.${module}:${entity}`;
}

function need(v: string | undefined, f: string): string {
  if (!v) throw new Error(`Canton instruction is missing ${f}`);
  return v;
}
