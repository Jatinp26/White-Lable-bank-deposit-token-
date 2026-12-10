# Customizing this reference for your use case

## 1. Make it yours (5 minutes)

```bash
make rename ORG=acme PREFIX=registry.acme.com/
make clean build test
```

This makes two changes:

- **Package names** become `acme-deposit-token`, `acme-dvp-settlement` and
  `acme-deposit-token-tests`. This is required: on a Canton network, smart
  contract upgrades treat equal package names as versions of the same
  package.
- **Key prefix**: every choice-context and metadata key moves under
  `registry.acme.com/` (`DepositToken.Types.keyPrefix`).

Directory and module names stay the same so the docs keep matching. Rename
the module namespace too if you like (`DepositToken.` → `Acme.DepositToken.`);
it is a plain search-and-replace over `*.daml`.

## 2. Instrument parameters

Everything instrument-specific is data, set at launch (`InstrumentProposal`):

| Parameter | Where | Example |
|---|---|---|
| instrument id | `InstrumentInfo.id` | `USD-TD`, `EUR-TD`, `SGD-TD`, `BOND-2031` |
| precision | `InstrumentInfo.decimals` | `2` for cents, `0` for whole units (max 10) |
| supervisors | `InstrumentInfo.supervisors` | regulator, auditor |
| supply cap and shards | `supplyCap`, `shardLimits` | `1_000_000.0`, `[400_000.0, 400_000.0]` |
| collateral reference | `collateralAccountRef` | segregated account number |
| TTLs and retention | `Limits` (`defaultLimits`: 7d / 30d / 400d) | set per policy |
| display metadata | `TokenRegistry.meta` | name, issuer LEI, terms URL |

One registry deployment can serve many instruments: launch one
`InstrumentProposal` per instrument.

## 3. Common variations

| You want… | Change |
|---|---|
| a stablecoin or e-money token (no core banking) | Keep the code. Treat `coreBankingRef` as your reserve-movement reference, and set `collateralAccountRef` to the reserve account. |
| a tokenized security (bond, fund unit) | Works as is; the DvP tests already issue `BOND-2031` with the same code. Add corporate actions as new templates in your own package. |
| four eyes on redemption completion | In `TransferInstruction.daml`, require `[admin, riskControl]` in the redemption `Accept` actors check, and update `instructionActions`. |
| no supervisor observers on holdings | Remove `inst.supervisors` from the `DepositHolding` observers; keep them on receipts and attestations. |
| receivers always auto-accept | Open accounts with `autoAccept = True` (the owner can change it with `AccountAgreement_SetAutoAccept`). |
| transfer limits (per transaction / per day) | Add a field to `AccountAgreement` (as `Optional`, to keep SCU-compatibility) and check it in `transferImpl`. |
| intermediated accounts (a provider) | `holderOf` rejects `provider = Some _`. Allow it, and decide whose authority credits the account. |
| iterated / netted DvP | Allocations reject `nextIterationFunding`. Netting within one batch already works. |

## 4. Adding a feature safely

1. **Write the test first** in `deposit-token-tests` (happy path and
   `submitMustFail` cases).
2. Keep value-bearing contracts signed by `admin` + `riskControl` (+ owner).
3. Movements **fetch** shared contracts (state, agreements). Only consume
   contracts specific to that movement.
4. Every deadline: `assertWithinDeadline` or `assertDeadlineExceeded`, never
   `getTime` comparisons. They stay valid for externally signed
   transactions.
5. New context keys go in `Types.daml` under `keyPrefix`. Document them in
   [REGISTRY-API.md](REGISTRY-API.md) and serve them from your API.
6. After a release, keep the old DAR and run
   `make upgrade-check OLD=<old>.dar` before uploading a new version:
   - add fields as `Optional`;
   - do not rename or remove choices;
   - do not change existing field types.

## 5. Production checklist

- [ ] `make rename` done; package names are unique to your organization.
- [ ] Build against the **Splice release DARs** your network runs
      (`make vendor REF=<release tag>`, or point `data-dependencies` at the
      released DARs).
- [ ] `admin`, `riskControl`, `compliance` and `pauser` on separate
      participants or HSM-backed external-party keys, operated by different
      teams.
- [ ] Registry API implemented per [REGISTRY-API.md](REGISTRY-API.md);
      wallets tested with disclosure only.
- [ ] Mint maker service deduplicates on `instructionId` / core-banking
      reference.
- [ ] Housekeeping job: expire `MintRequest`, `DepositTransferInstruction`,
      `DepositAllocation` and `SettlementReceipt` past their deadlines.
- [ ] Shard sizing: number of shards ≈ peak concurrent mints and
      redemptions.
- [ ] PQS (or the update stream) for audit and reporting, not ACS scans.
- [ ] Pause runbook: who holds `pauser`, and who unpauses (admin + risk).
- [ ] Legal review of the account-agreement terms (`termsHash`) and of the
      supervisor visibility.
