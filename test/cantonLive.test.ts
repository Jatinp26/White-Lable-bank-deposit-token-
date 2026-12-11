import { describe, expect, it } from "vitest";
import { checker, maker, testApp } from "./helpers.js";
import { buildSignedInstruction } from "../src/chains/instruction.js";
import { INTENT } from "../src/chains/types.js";
import { readFileSync } from "node:fs";
import { LedgerClient } from "../src/chains/canton/ledgerClient.js";
import { LedgerRegistryReader, TwdTdPlanner } from "../src/chains/canton/registry.js";
import { InteractiveSubmissionClient } from "../src/infra/canton/interactiveSubmission.js";

/**
 * End-to-end against a real participant. Skipped unless a LocalNet is up:
 *   canton-localnet/run.sh   then   CANTON_LIVE_URL=http://localhost:7575 CANTON_PARTIES_FILE=canton-localnet/parties.json npx vitest run test/cantonLive.test.ts
 */
const url = process.env.CANTON_LIVE_URL;
const parties = process.env.CANTON_PARTIES_FILE;

describe.skipIf(!url || !parties)("Canton live: TWD-TD Token Standard registry", () => {
  const live = async () => {
    const app = await testApp({ CANTON_MODE: "live", CANTON_LEDGER_URL: url!, CANTON_PARTIES_FILE: parties! });
    // The mock core bank is in-memory while the ledger persists: align its liability with on-ledger supply.
    const rec = await app.ops.reconcile();
    if (!rec.ok) {
      app.core.tamperLiability(rec.diff);
      app.ops.intakePaused = false;
      expect((await app.ops.reconcile()).ok).toBe(true);
    }
    return app;
  };
  const bal = async (app: any, id: string) => (await app.ops.walletBalances()).find((w: any) => w.id === id).balances.CANTON as number;

  it("mint (four-eyes) → allocate → transfer → redeem settle on ledger with the invariant intact", async () => {
    const app = await live();
    const before = await app.ops.reconcile();
    const hq0 = await bal(app, "HQ");
    const north0 = await bal(app, "BR-NORTH");
    const run = async (body: any) => {
      const r = await app.ops.create(maker, { chain: "CANTON", ...body });
      const done = await app.ops.approve(checker, r.id, true);
      expect(done.status, done.error).toBe("SETTLED");
      return done;
    };
    await run({ type: "MINT", toWallet: "HQ", amount: 70_000_000 });
    await run({ type: "ALLOCATE", fromWallet: "HQ", toWallet: "BR-WEST", amount: 30_000_000 });
    await run({ type: "TRANSFER", fromWallet: "BR-WEST", toWallet: "BR-NORTH", amount: 10_000_000 });
    await run({ type: "REDEEM", fromWallet: "BR-NORTH", amount: 4_000_000 });
    expect(await bal(app, "HQ")).toBe(hq0 + 40_000_000);
    expect(await bal(app, "BR-NORTH")).toBe(north0 + 6_000_000);
    const rec = await app.ops.reconcile();
    expect(rec.supply.CANTON).toBe(before.supply.CANTON + 66_000_000);
  }, 120_000);

  it("a replayed signed instruction is reported as already executed and not applied twice", async () => {
    const app = await live();
    const route = app.router.route("CANTON");
    const hq = app.wallets.get("HQ")!.cantonParty;
    const signed = await buildSignedInstruction({ profile: route.profile, intent: INTENT.MINT_ONLY, to: hq, amountRaw: 1_000n * 10n ** 18n, reference: { e2e: Date.now() } }, app.signer);
    const first = await route.adapter.submit(signed);
    expect(first.alreadyExecuted).toBeFalsy();
    const supply = await route.adapter.totalSupply();
    const again = await route.adapter.submit(signed);
    expect(again.alreadyExecuted).toBe(true);
    expect(await route.adapter.totalSupply()).toBe(supply);
    expect(await route.adapter.isExecuted(signed.csi.instructionId)).toBe(true);
  }, 60_000);

  it("the ledger refuses a wallet without an account agreement (KYC), whatever the relayer signs", async () => {
    const app = await live();
    const route = app.router.route("CANTON");
    const hq = app.wallets.get("HQ")!.cantonParty;
    const south = app.wallets.get("BR-SOUTH")!.cantonParty;
    const signed = await buildSignedInstruction({ profile: route.profile, intent: INTENT.BURN_AND_MINT, from: hq, to: south, amountRaw: 10n ** 18n, reference: { e2e: Date.now() } }, app.signer);
    await expect(route.adapter.submit(signed)).rejects.toThrow(/account agreement/);
  }, 60_000);

  it("the participant prepares the external-signing transactions (mint co-signed, transfer with disclosures, redeem)", async () => {
    const p = JSON.parse(readFileSync(parties!, "utf8"));
    const reader = new LedgerRegistryReader(new LedgerClient({ baseUrl: url!, userId: "twdtd-relayer" }), {
      packageName: "twdtd-deposit-token", issuerParty: p.issuer, instrumentId: "TWD-TD", keyPrefix: "twdtd.demobank.tw/",
    });
    const planner = new TwdTdPlanner(reader);
    const client = new InteractiveSubmissionClient({ baseUrl: url!, userId: "twdtd-relayer" });
    const id = `e2e-${Date.now()}`;
    for (const plan of [
      await planner.mintCreateAndApprove(p.HQ, "1.0", id + "-m"),
      await planner.transfer(p.HQ, p["BR-EAST"], "1.0", id + "-t"),
      await planner.redeem(p.HQ, "1.0", id + "-r"),
    ]) {
      const prepared = await client.prepare({ commandId: id + plan.actAs.length + Math.random(), commands: plan.commands, actAs: plan.actAs, disclosedContracts: plan.disclosed });
      expect(Buffer.from(prepared.preparedTransactionHash, "base64")).toHaveLength(32);
    }
  }, 60_000);
});
