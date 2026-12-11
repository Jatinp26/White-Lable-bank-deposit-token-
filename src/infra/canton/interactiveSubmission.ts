import { toMinor, type AssetId, type LedgerIntent, type PartyRef } from "../../ports/intent.js";
import {
  AccountSpec, AdapterHealth, AssetSpec, FinalityEvent, LedgerDescriptor, LedgerEvent, LedgerPort, LedgerRefusal,
  NativeAccountRef, NativeAssetRef, Signature, SubmitReceipt, UnsignedPayload,
} from "../../ports/ledger.js";
import type { DisclosedContract } from "../../chains/canton/ledgerClient.js";
import { fromDamlDecimal, toDamlDecimal } from "../../chains/canton/decimal.js";
import { RegistryReader, TwdTdPlanner } from "../../chains/canton/registry.js";

/**
 * D-3: Canton external parties via JSON Ledger API v2 interactive submission
 * (/v2/interactive-submission/prepare, /execute). Every actAs party signs the
 * prepared-transaction hash with its own Ed25519 key held by the custody pillar;
 * no Ledger API user holds actAs rights for the issuer or risk control.
 */

export type TokenProvider = () => Promise<string | undefined>;

export interface InteractiveClientConfig {
  baseUrl: string;
  userId: string;
  token?: TokenProvider;
  synchronizerId?: string;
  fetchImpl?: typeof fetch;
}

export interface PrepareRequest {
  commandId: string;
  commands: unknown[];
  actAs: string[];
  disclosedContracts?: DisclosedContract[];
}

export interface PrepareResponse {
  /** base64 protobuf PreparedTransaction */
  preparedTransaction: string;
  /** base64 hash that the external party signs */
  preparedTransactionHash: string;
  hashingSchemeVersion: string;
}

export interface PartySignature {
  party: string;
  /** base64 Ed25519 signature over the decoded hash bytes */
  signature: string;
}

export class InteractiveSubmissionError extends Error {
  constructor(message: string, readonly status: number, readonly body: unknown) {
    super(message);
  }
}

/** The fingerprint is the namespace part of a Canton party id: `hint::<fingerprint>`. */
export function partyFingerprint(party: string): string {
  const i = party.indexOf("::");
  if (i < 0 || i === party.length - 2) throw new Error(`party ${party} has no namespace fingerprint`);
  return party.slice(i + 2);
}

export class InteractiveSubmissionClient {
  private readonly fetchImpl: typeof fetch;
  constructor(private readonly cfg: InteractiveClientConfig) {
    this.fetchImpl = cfg.fetchImpl ?? fetch;
  }

  /** prepare needs a synchronizer: configured, else the disclosed contracts', else the one the first actAs party is connected to. */
  private async synchronizerFor(r: PrepareRequest): Promise<string> {
    const known = this.cfg.synchronizerId ?? r.disclosedContracts?.[0]?.synchronizerId;
    if (known) return known;
    const res = await this.request("GET", `/v2/state/connected-synchronizers?party=${encodeURIComponent(r.actAs[0])}`);
    const id = res?.connectedSynchronizers?.[0]?.synchronizerId;
    if (!id) throw new InteractiveSubmissionError(`no synchronizer connected for ${r.actAs[0]}`, 502, res);
    return id;
  }

  async prepare(r: PrepareRequest): Promise<PrepareResponse> {
    const synchronizerId = await this.synchronizerFor(r);
    const res = await this.post("/v2/interactive-submission/prepare", {
      userId: this.cfg.userId,
      commandId: r.commandId,
      commands: r.commands,
      actAs: r.actAs,
      readAs: [],
      disclosedContracts: r.disclosedContracts ?? [],
      synchronizerId,
      verboseHashing: false,
      packageIdSelectionPreference: [],
    });
    if (!res?.preparedTransaction || !res?.preparedTransactionHash) {
      throw new InteractiveSubmissionError("prepare returned no prepared transaction", 502, res);
    }
    return res as PrepareResponse;
  }

  async execute(p: {
    preparedTransaction: string;
    hashingSchemeVersion: string;
    submissionId: string;
    signatures: PartySignature[];
  }): Promise<void> {
    await this.post("/v2/interactive-submission/execute", {
      userId: this.cfg.userId,
      preparedTransaction: p.preparedTransaction,
      hashingSchemeVersion: p.hashingSchemeVersion,
      submissionId: p.submissionId,
      deduplicationPeriod: { Empty: {} },
      partySignatures: {
        signatures: p.signatures.map((s) => ({
          party: s.party,
          signatures: [{
            format: "SIGNATURE_FORMAT_CONCAT",
            signature: s.signature,
            signedBy: partyFingerprint(s.party),
            signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519",
          }],
        })),
      },
    });
  }

  async ledgerEnd(): Promise<number> {
    return Number((await this.request("GET", "/v2/state/ledger-end")).offset);
  }

  private post(path: string, body: unknown) {
    return this.request("POST", path, body);
  }

  private async request(method: "GET" | "POST", path: string, body?: unknown): Promise<any> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const token = this.cfg.token ? await this.cfg.token() : undefined;
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await this.fetchImpl(this.cfg.baseUrl.replace(/\/$/, "") + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      /* raw */
    }
    if (!res.ok) throw new InteractiveSubmissionError(`Ledger API ${method} ${path}: ${res.status}`, res.status, parsed);
    return parsed;
  }
}

export interface CantonExternalConfig {
  ledgerId: string;
  client: InteractiveSubmissionClient;
  /** The issuer's registry view (choice contexts + disclosures). */
  registry: RegistryReader;
  asset: AssetId;
  /** PartyRef (platform name) → Canton external party id. */
  parties: Record<PartyRef, string>;
  /** Canton party id → custody keyRef of its external signing key (issuer, riskControl, wallets). */
  keyRefs: Record<string, string>;
  ttlMs?: number;
  clock?: () => Date;
  pollMs?: number;
  maxPolls?: number;
}

interface Pending {
  prepared: PrepareResponse;
  signerParties: string[];
  payload: UnsignedPayload;
}

const DAML_SCALE = 10;
const toDaml = (amount: string, scale: number) => toDamlDecimal(toMinor(amount, scale) * 10n ** BigInt(18 - scale));
const b64ToHex = (b: string) => Buffer.from(b, "base64").toString("hex");

/**
 * LedgerPort over the TWD-TD Token Standard registry with external signing. MINT/BURN/TRANSFER;
 * ATOMIC (allocations + SettleBatch, daml/twdtd-dvp) and CONTRACT_CALL are refused with
 * CAPABILITY_MISSING until wired. Event streaming is R2 (update stream).
 */
export class CantonExternalAdapter implements LedgerPort {
  private readonly pending = new Map<string, Pending>();
  private readonly status = new Map<string, FinalityEvent[]>();
  private readonly clock: () => Date;
  private readonly planner: TwdTdPlanner;

  constructor(private readonly cfg: CantonExternalConfig) {
    this.clock = cfg.clock ?? (() => new Date());
    this.planner = new TwdTdPlanner(cfg.registry, this.clock);
  }

  describe(): LedgerDescriptor {
    return {
      ledgerId: this.cfg.ledgerId,
      family: "CANTON",
      network: "Canton Token Standard V2 (JSON Ledger API v2, interactive submission)",
      capabilities: ["TOKEN_BASIC", "ALLOWLIST_ONCHAIN", "PRIVACY_SUBTX"],
      finality: { model: "IMMEDIATE", typicalSec: 2 },
      signAlgos: ["ED25519"],
    };
  }

  async bindAsset(spec: AssetSpec): Promise<NativeAssetRef> {
    if (spec.asset !== this.cfg.asset) throw new LedgerRefusal("UNKNOWN_ASSET", `${spec.asset} is not bound on ${this.cfg.ledgerId}`);
    const factory = await this.cfg.registry.factory();
    return { asset: spec.asset, ledgerId: this.cfg.ledgerId, nativeId: factory.contractId };
  }

  async openAccount(spec: AccountSpec, asset?: AssetId): Promise<NativeAccountRef> {
    // External parties are allocated with their own key during onboarding
    // (topology transaction signed by the party key); here we only resolve.
    const party = this.party(spec.party);
    const ag = await this.cfg.registry.agreement(party);
    if (!ag) throw new LedgerRefusal("NOT_ALLOWLISTED", `no account agreement (KYC) for ${spec.party}`);
    return { party: spec.party, asset, nativeId: ag.contractId };
  }

  private party(ref: PartyRef): string {
    const p = this.cfg.parties[ref];
    if (!p) throw new LedgerRefusal("UNKNOWN_ACCOUNT", `no Canton party for ${ref}`);
    return p;
  }

  async prepare(intent: LedgerIntent): Promise<UnsignedPayload> {
    if (intent.type === "ATOMIC" || intent.type === "CONTRACT_CALL") {
      throw new LedgerRefusal("CAPABILITY_MISSING", `${intent.type} not supported on Canton adapter yet`);
    }
    if (intent.legs.length !== 1) throw new LedgerRefusal("INVALID_INTENT", "Canton adapter takes one leg per intent");
    const leg = intent.legs[0];
    if ((leg.asset ?? intent.asset) !== this.cfg.asset) throw new LedgerRefusal("UNKNOWN_ASSET", `${intent.asset} not on ${this.cfg.ledgerId}`);
    if (leg.scale > DAML_SCALE) throw new LedgerRefusal("INVALID_INTENT", "scale exceeds Daml Numeric 10");
    const amount = toDaml(leg.amount, leg.scale);
    const id = intent.intentId;
    const plan =
      intent.type === "MINT" ? await this.planner.mintCreateAndApprove(this.party(leg.to!), amount, id)
      : intent.type === "BURN" ? await this.planner.redeem(this.party(leg.from!), amount, id)
      : await this.planner.transfer(this.party(leg.from!), this.party(leg.to!), amount, id);
    const actAs = plan.actAs;
    const signerKeyRefs = actAs.map((p) => {
      const k = this.cfg.keyRefs[p];
      if (!k) throw new LedgerRefusal("ROLE_MISSING", `no external key for ${p}`);
      return k;
    });
    const prepared = await this.cfg.client.prepare({ commandId: id, commands: plan.commands, actAs, disclosedContracts: plan.disclosed });
    const now = this.clock();
    const payload: UnsignedPayload = {
      payloadId: `cx-${id}`,
      intentId: id,
      ledgerId: this.cfg.ledgerId,
      family: "CANTON",
      chainPayload: prepared.preparedTransaction,
      digests: actAs.map(() => b64ToHex(prepared.preparedTransactionHash)),
      algo: "ED25519",
      signerKeyRefs,
      notBefore: now.toISOString(),
      expiresAt: intent.expiresAt,
      decodedIntent: intent,
    };
    this.pending.set(id, { prepared, signerParties: actAs, payload });
    return payload;
  }

  async submit(payload: UnsignedPayload, signatures: Signature[]): Promise<SubmitReceipt> {
    if (await this.isExecuted(payload.intentId)) return { intentId: payload.intentId, ledgerRef: `receipt:${payload.intentId}`, duplicate: true };
    const p = this.pending.get(payload.intentId);
    if (!p || p.payload.chainPayload !== payload.chainPayload) throw new LedgerRefusal("INVALID_INTENT", "payload was not prepared by this adapter");
    if (this.clock().toISOString() > payload.expiresAt) {
      this.push(payload.intentId, { state: "EXPIRED", reason: "EXPIRED" });
      return { intentId: payload.intentId, ledgerRef: "", duplicate: false };
    }
    const sigs = p.signerParties.map((party, i) => {
      const s = signatures.find((x) => x.keyRef === payload.signerKeyRefs[i]);
      if (!s) throw new LedgerRefusal("BAD_SIGNATURE", `missing signature for ${party}`);
      return { party, signature: s.signature };
    });
    try {
      await this.cfg.client.execute({
        preparedTransaction: p.prepared.preparedTransaction,
        hashingSchemeVersion: p.prepared.hashingSchemeVersion,
        submissionId: payload.intentId,
        signatures: sigs,
      });
      this.push(payload.intentId, { state: "SUBMITTED" });
    } catch (e) {
      this.push(payload.intentId, { state: "REJECTED", reason: normalise(e), detail: String((e as Error).message) });
    }
    return { intentId: payload.intentId, ledgerRef: `submission:${payload.intentId}`, duplicate: false };
  }

  private push(intentId: string, e: Omit<FinalityEvent, "intentId" | "at">) {
    const list = this.status.get(intentId) ?? [];
    list.push({ intentId, at: this.clock().toISOString(), ...e });
    this.status.set(intentId, list);
  }

  async *track(intentId: string): AsyncIterable<FinalityEvent> {
    for (const e of this.status.get(intentId) ?? []) {
      yield e;
      if (e.state === "REJECTED" || e.state === "EXPIRED") return;
    }
    const polls = this.cfg.maxPolls ?? 30;
    for (let i = 0; i < polls; i++) {
      const r = await this.cfg.registry.receipt(intentId);
      if (r) {
        yield { intentId, state: "FINAL", ledgerRef: r.contractId, at: this.clock().toISOString() };
        return;
      }
      await new Promise((res) => setTimeout(res, this.cfg.pollMs ?? 500));
    }
    // Unknown outcome is NOT a definite failure (H-5): L3 must not reverse.
    yield { intentId, state: "SUBMITTED", detail: "no receipt yet", at: this.clock().toISOString() };
  }

  async balanceOf(party: PartyRef): Promise<string> {
    const rows = await this.cfg.registry.holdings(this.party(party));
    return damlString(rows.reduce((a, h) => a + fromDamlDecimal(h.amount), 0n));
  }

  async supplyOf(asset: AssetId): Promise<string> {
    if (asset !== this.cfg.asset) throw new LedgerRefusal("UNKNOWN_ASSET", asset);
    const shards = await this.cfg.registry.shards();
    return damlString(shards.reduce((a, s) => a + fromDamlDecimal(s.createArgument.issued), 0n));
  }

  async isExecuted(intentId: string): Promise<boolean> {
    return (await this.cfg.registry.receipt(intentId)) !== undefined;
  }

  // eslint-disable-next-line require-yield
  async *events(): AsyncIterable<LedgerEvent> {
    // R2: subscribe to /v2/updates for the issuer party and map Holding create/archive.
    return;
  }

  async health(): Promise<AdapterHealth> {
    try {
      return { ok: true, height: String(await this.cfg.client.ledgerEnd()) };
    } catch (e) {
      return { ok: false, height: "-", detail: String(e) };
    }
  }
}

function damlString(raw: bigint): string {
  return raw === 0n ? "0.0" : toDamlDecimal(raw);
}

function normalise(e: unknown): FinalityEvent["reason"] {
  const t = JSON.stringify((e as InteractiveSubmissionError)?.body ?? String(e));
  if (/SIGNATURE|INVALID_SIGNATURE|signedBy/i.test(t)) return "BAD_SIGNATURE";
  if (/account agreement|is not active|not.?allowlisted/i.test(t)) return "NOT_ALLOWLISTED";
  if (/shard .*limit exceeded|supply cap/i.test(t)) return "SUPPLY_CAP";
  if (/insufficient|Insufficient/.test(t)) return "INSUFFICIENT_BALANCE";
  if (/paused/i.test(t)) return "PAUSED";
  return "LEDGER_ERROR";
}

