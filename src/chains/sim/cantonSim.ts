import { createHash } from "node:crypto";
import { ChainProfile } from "../profile.js";
import { AdapterStatus, CHAIN, ChainAdapter, INTENT, SignedInstruction, SubmitResult } from "../types.js";
import { randomHex, TOKEN_DECIMALS } from "../../util.js";
import { CsiRejected, SignerRoles, verifyCsi } from "../verify.js";

export class LedgerRejection extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "LedgerRejection";
  }
}

interface Holding {
  cid: string;
  owner: string;
  amount: bigint;
}

interface Shard {
  limit: bigint;
  issued: bigint;
}

export interface SimCantonConfig {
  profile: ChainProfile;
  issuerParty: string;
  riskParty: string;
  /** Rights of the relayer's Ledger API user. */
  relayerActAs: Set<string>;
  /** Rights of the risk-control user; never the relayer's. */
  riskActAs: Set<string>;
  /** Parties with an active AccountAgreement (KYC'd, auto-accept). */
  accounts: Set<string>;
  supplyCap: bigint;
  shardCount?: number;
  /** Instrument decimals on ledger (TWD-TD: 2). */
  decimals?: number;
  signerRoles: SignerRoles;
  now?: () => number;
}

/**
 * In-memory stand-in for a participant running daml/twdtd-deposit-token: four-eyes mint
 * (issuer request + risk-control approval), sharded supply cap, KYC and freeze on both sides,
 * pause, owner + issuer co-signed redemption, and one SettlementReceipt per instruction.
 */
export class SimCantonAdapter implements ChainAdapter {
  readonly chain = CHAIN.CANTON;
  readonly mode = "sim" as const;
  private holdings: Holding[] = [];
  private readonly shards: Shard[];
  private readonly receipts = new Map<string, string>();
  private readonly frozen = new Map<string, string>();
  private paused?: string;
  private offset = 0;

  constructor(private readonly cfg: SimCantonConfig) {
    const n = cfg.shardCount ?? 4;
    this.shards = Array.from({ length: n }, (_, k) => ({ limit: cfg.supplyCap / BigInt(n) + (k === 0 ? cfg.supplyCap % BigInt(n) : 0n), issued: 0n }));
  }

  freeze(party: string, reason: string) {
    this.frozen.set(party, reason);
  }

  unfreeze(party: string) {
    this.frozen.delete(party);
  }

  pause(reason: string) {
    this.paused = reason;
  }

  unpause() {
    this.paused = undefined;
  }

  async submit(i: SignedInstruction): Promise<SubmitResult> {
    const { csi } = i;
    const prior = this.receipts.get(csi.instructionId);
    if (prior) return { chainRef: prior, alreadyExecuted: true };
    try {
      verifyCsi(i, this.cfg.profile, this.cfg.signerRoles, (this.cfg.now ?? (() => Math.floor(Date.now() / 1000)))());
    } catch (err) {
      if (err instanceof CsiRejected) throw new LedgerRejection("PERMISSION_DENIED", err.message);
      throw err;
    }
    const unit = 10n ** BigInt(TOKEN_DECIMALS - (this.cfg.decimals ?? 2));
    if (csi.amount <= 0n || csi.amount % unit !== 0n) throw new LedgerRejection("FAILED_PRECONDITION", "amount is not a positive multiple of the instrument's smallest unit");
    if (this.paused) throw new LedgerRejection("FAILED_PRECONDITION", `instrument is paused: ${this.paused}`);
    const { from, to } = i.native;
    const amount = csi.amount;
    switch (csi.intent) {
      case INTENT.MINT_ONLY: {
        this.requireRights(this.cfg.relayerActAs, [this.cfg.issuerParty], "relayer");
        this.requireRights(this.cfg.riskActAs, [this.cfg.riskParty], "risk-control");
        this.requireActive(to);
        this.shardFor(csi.instructionId, amount).issued += amount;
        this.holdings.push({ cid: this.cid(), owner: to!, amount });
        break;
      }
      case INTENT.BURN_AND_MINT: {
        this.requireRights(this.cfg.relayerActAs, [from!], "relayer");
        this.requireActive(from);
        this.requireActive(to);
        this.spend(from!, amount);
        this.holdings.push({ cid: this.cid(), owner: to!, amount });
        break;
      }
      case INTENT.BURN_ONLY: {
        this.requireRights(this.cfg.relayerActAs, [from!, this.cfg.issuerParty], "relayer");
        this.requireActive(from);
        this.spend(from!, amount);
        this.shards[this.hash(csi.instructionId) % this.shards.length].issued -= amount;
        break;
      }
      default:
        throw new LedgerRejection("INVALID_ARGUMENT", "unknown intent");
    }
    this.offset += 1;
    const updateId = "1220" + randomHex(32).slice(2);
    this.receipts.set(csi.instructionId, updateId);
    return { chainRef: updateId };
  }

  private cid(): string {
    return "00" + randomHex(32).slice(2);
  }

  private hash(id: string): number {
    return createHash("sha256").update(id).digest().readUInt32BE(0);
  }

  private shardFor(instructionId: string, amount: bigint): Shard {
    const fits = this.shards.filter((s) => s.limit - s.issued >= amount);
    if (fits.length === 0) throw new LedgerRejection("FAILED_PRECONDITION", "supply shard limit exceeded (supply cap)");
    return fits[this.hash(instructionId) % fits.length];
  }

  private requireRights(rights: Set<string>, parties: string[], user: string) {
    for (const p of parties) {
      if (!p || !rights.has(p)) throw new LedgerRejection("PERMISSION_DENIED", `${user} user may not actAs ${p}`);
    }
  }

  private requireActive(party: string | undefined) {
    if (!party || !this.cfg.accounts.has(party)) throw new LedgerRejection("NOT_FOUND", `no account agreement (KYC) for ${party}`);
    const reason = this.frozen.get(party);
    if (reason) throw new LedgerRejection("FAILED_PRECONDITION", `account of ${party} is not active: AS_Frozen ${reason}`);
  }

  private spend(owner: string, amount: bigint) {
    const mine = this.holdings.filter((h) => h.owner === owner).sort((a, b) => (a.amount === b.amount ? 0 : a.amount > b.amount ? -1 : 1));
    const picked: Holding[] = [];
    let total = 0n;
    for (const h of mine) {
      if (total >= amount) break;
      picked.push(h);
      total += h.amount;
    }
    if (total < amount) throw new LedgerRejection("FAILED_PRECONDITION", `insufficient holdings for ${owner}`);
    const archived = new Set(picked.map((h) => h.cid));
    this.holdings = this.holdings.filter((h) => !archived.has(h.cid));
    if (total > amount) this.holdings.push({ cid: this.cid(), owner, amount: total - amount });
  }

  async isExecuted(instructionId: string): Promise<boolean> {
    return this.receipts.has(instructionId);
  }

  async totalSupply(): Promise<bigint> {
    return this.shards.reduce((a, s) => a + s.issued, 0n);
  }

  async balanceOf(holder: string): Promise<bigint> {
    return this.holdings.filter((h) => h.owner === holder).reduce((a, h) => a + h.amount, 0n);
  }

  holdingCount(holder: string): number {
    return this.holdings.filter((h) => h.owner === holder).length;
  }

  async status(): Promise<AdapterStatus> {
    return { chain: this.chain, mode: this.mode, network: "模擬 Canton（Token Standard V2 · 銀行間私有同步器 deposits）", height: String(this.offset), healthy: true };
  }
}
