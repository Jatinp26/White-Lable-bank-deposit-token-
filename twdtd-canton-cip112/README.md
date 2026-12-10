# TWD-TD on Canton: Token Standard V2 (CIP-0056 / CIP-0112) deposit-token registry

This is a Daml 3 rewrite of the TWD tokenized-deposit ledger layer from the
white-label bank MVP. Every deposit token is a Canton Token Standard V2
`Holding`, so any CIP-0056 wallet, exchange or DvP app can hold, transfer,
allocate and settle it with no bank-specific integration. Every control the MVP
enforced off-ledger in TypeScript is now enforced by the ledger itself:

- four-eyes issuance
- KYC and freeze
- pause
- expiry
- supply cap
- DvP atomicity

| | |
|---|---|
| **SDK** | Daml 3.5.2 (`dpm`), LF target `2.1` (same as the Splice Token Standard API DARs) |
| **Standard** | `splice-api-token-*-v2`: Holding, TransferInstruction, Allocation, AllocationInstruction, AllocationRequest, Metadata V1 |
| **Packages** | `twdtd-deposit-token` (registry), `twdtd-dvp` (generic DvP app), `twdtd-tests` (Daml Script) |
| **Tests** | 17 scenarios, all passing. 38 negative (`submitMustFail`) checks |
| **Size** | about 1.8k lines of contract code and 900 lines of tests |

---

## 1. Repository layout

```
twdtd-canton-cip112/
├── multi-package.yaml                  # dpm build --all, in dependency order
├── scripts/build.sh                    # build everything + run the test suite
├── vendor/splice-token-standard/       # Token Standard V2 API sources (Apache-2.0, unmodified Daml)
│   ├── splice-api-token-metadata-v1/
│   ├── splice-api-token-holding-v2/
│   ├── splice-api-token-transfer-instruction-v2/
│   ├── splice-api-token-allocation-v2/
│   ├── splice-api-token-allocation-instruction-v2/
│   └── splice-api-token-allocation-request-v2/
│
├── twdtd-deposit-token/                # THE REGISTRY (one DAR, upload to bank + risk nodes)
│   └── daml/TwdTd/
│       ├── Types.daml                  # InstrumentInfo, statuses, choice-context and metadata keys
│       ├── Util.daml                   # guards: actors, amounts, uniqueness, context lookup
│       ├── Config.daml                 # InstrumentState: pause/unpause, TTL limits (circuit breaker)
│       ├── Holding.daml                # DepositHolding  ⟶ implements HoldingV2.Holding
│       ├── Account.daml                # OnboardingRole, AccountOpeningOffer, AccountAgreement (KYC/freeze/legal hold)
│       ├── Supply.daml                 # SupplyControl + SupplyShard (sharded cap) + SupplyAttestation
│       ├── Issuance.daml               # MintRequest: maker (bank ops) / checker (risk control)
│       ├── TransferInstruction.daml    # DepositTransferInstruction ⟶ TransferInstructionV2 (2-step + redemption)
│       ├── Allocation.daml             # DepositAllocation ⟶ AllocationV2.Allocation
│       ├── Registry.daml               # TokenRegistry ⟶ TransferFactory, AllocationFactory, SettlementFactory
│       ├── Receipt.daml                # SettlementReceipt with retention + expiry
│       └── Bootstrap.daml              # InstrumentProposal → atomic launch of a whole instrument
│
├── twdtd-dvp/                          # GENERIC DvP APP (depends ONLY on the Token Standard APIs)
│   └── daml/TwdTd/Dvp/Trade.daml       # DvpTrade, DvpAllocationRequest ⟶ AllocationRequestV2
│
└── twdtd-tests/                        # DAML SCRIPT SUITE
    └── daml/TwdTd/Test/
        ├── Setup.daml                  # world builder: banks, regulator, accounts, helpers
        ├── Lifecycle.daml              # mint, transfers, merge, redemption, supply, housekeeping
        ├── Security.daml               # attack and misuse scenarios (all must fail)
        └── Dvp.daml                    # cross-registry atomic DvP + unwind after deadline
```

`twdtd-dvp` does not import the registry package. It settles any pair of
Token Standard V2 instruments. The tests use it for TWD-TD against a bond
instrument from a second registry.

---

## 2. Architecture

### 2.1 Parties and trust model

The MVP had a single `issuer` party that could mint, burn and move everything
alone. Here the bank's powers are split across separate parties. In production
they should be hosted on separate participants with separate keys.

```mermaid
flowchart LR
  subgraph Bank["Issuing bank"]
    ADM["admin<br/><i>bank operations</i><br/>instrument admin, registry API"]
    RISK["riskControl<br/><i>treasury / risk</i><br/>4-eyes co-signatory"]
    CMP["compliance<br/><i>KYC / AML</i><br/>accounts, freeze, legal hold"]
    PAU["pauser<br/><i>incident desk</i><br/>can only pause"]
  end
  REG["supervisors<br/><i>FSC / CBC</i><br/>observer on everything"]
  H1["Holder A<br/>(external party, own key)"]
  H2["Holder B"]
  EXE["DvP executor<br/>(e.g. TDCC / venue)"]

  ADM -- "co-signs every holding" --- RISK
  CMP -- "co-signs account agreements" --- ADM
  H1 -- "signs own holdings + agreement" --- ADM
  REG -. observes .- ADM
  EXE -. "settles allocations" .- ADM
```

| Party | Can do alone | Cannot do alone |
|---|---|---|
| `admin` | propose a mint, earmark and complete a redemption the holder already requested, expire stale contracts, close accounts | create tokens, change the cap, unpause, move anyone's holdings |
| `riskControl` | approve or reject mint requests | initiate a mint, touch holdings |
| `compliance` | offer accounts, freeze/suspend, renew KYC, place a legal hold | create value, move funds |
| `pauser` | **pause** the instrument | unpause (needs `admin` + `riskControl`) |
| holder | transfer, allocate, withdraw own pending instructions, request redemption | burn, mint, bypass KYC or freeze, spend locked funds |
| `supervisors` | read: they are observers on every holding, agreement, receipt and attestation | anything (they control no choices) |

Every `DepositHolding` has **three signatories**: `admin`, `riskControl` and
`owner`. So:

- no bank key alone can create or archive value;
- the owner cannot burn alone;
- the owner cannot be debited without consenting.

### 2.2 Contract map

```mermaid
classDiagram
  direction LR
  class TokenRegistry {
    <<TransferFactory · AllocationFactory · SettlementFactory>>
    sig: admin, risk
  }
  class InstrumentState {
    paused, pauseReason, limits
    sig: admin, risk · obs: pauser, supervisors
  }
  class SupplyControl {
    supplyCap, shardCount, allocatedLimit
  }
  class SupplyShard {
    shardId, limit, issued
  }
  class SupplyAttestation
  class AccountAgreement {
    kycRef, kycValidUntil, status, autoAccept
    sig: admin, risk, compliance, owner
  }
  class DepositHolding {
    <<HoldingV2.Holding>>
    amount, lock?
    sig: admin, risk, owner
  }
  class MintRequest
  class DepositTransferInstruction {
    <<TransferInstructionV2>>
    kind, status
  }
  class DepositAllocation {
    <<AllocationV2.Allocation>>
  }
  class SettlementReceipt {
    retainUntil
  }

  TokenRegistry ..> InstrumentState : reads via context
  TokenRegistry ..> AccountAgreement : reads via context
  TokenRegistry --> DepositHolding : consumes / creates
  TokenRegistry --> DepositTransferInstruction : creates
  TokenRegistry --> DepositAllocation : creates
  SupplyControl "1" --> "n" SupplyShard : sizes
  SupplyControl --> SupplyAttestation : Attest
  MintRequest --> SupplyShard : Issue
  MintRequest --> AccountAgreement : Credit
  MintRequest --> SettlementReceipt
  DepositTransferInstruction --> SupplyShard : Retire (redemption)
  DepositTransferInstruction --> SettlementReceipt
  AccountAgreement --> DepositHolding : Credit (only path to mint a holding)
```

### 2.3 Choice context (what the registry API serves to wallets)

Wallets are not stakeholders on the registry. As with Canton Coin, the bank's
**registry off-ledger API** serves the factory together with a `ChoiceContext`
and the matching **explicitly disclosed contracts**. Every registry choice
reads these keys and fails closed if one is missing or wrong:

| Context key | Contract | Used by |
|---|---|---|
| `twdtd.bank/instrument-state` | `InstrumentState` | every movement (pause check, TTL limits) |
| `twdtd.bank/sender-account` | sender's `AccountAgreement` | transfer, allocate |
| `twdtd.bank/receiver-account` | receiver's `AccountAgreement` | transfer, accept |
| `twdtd.bank/supply-shard` | a `SupplyShard` | redemption completion |
| `twdtd.bank/account/<party>/<accountId>` | each authorizer's `AccountAgreement` | `SettleBatch` / `Allocation_Settle` |

Metadata keys: `twdtd.bank/core-banking-ref`, `…/instruction-id`,
`…/instruction-status`, `…/reason`.

This replaces the MVP's `readAs issuer` submissions, which only worked while
every holder sat on the bank's own participant. Holders can now be
**external parties** on any participant.

---

## 3. Flows

### 3.1 Issuance (four-eyes mint, sharded cap)

```mermaid
sequenceDiagram
  autonumber
  participant CB as Core banking
  participant ADM as admin (bank ops)
  participant RISK as riskControl
  participant L as Ledger
  CB->>ADM: fiat deposit booked (ref CB-123)
  ADM->>L: create MintRequest{owner, accountId, amount, instructionId, coreBankingRef, expiresAt}
  Note over L: signatory admin only; it creates nothing of value
  RISK->>L: MintRequest_Approve{stateCid, shardCid, agreementCid}
  L->>L: fetchLiveState (fails while paused)
  L->>L: SupplyShard_Issue (issued + amount ≤ shard.limit)
  L->>L: AccountAgreement_Credit (active, KYC valid, not frozen)
  L-->>RISK: DepositHolding + SettlementReceipt(RK_Mint)
```

The cap is split across `SupplyShard`s, so concurrent mints and redemptions do
not contend on one contract. `SupplyControl` enforces
`Σ shard.limit = allocatedLimit ≤ supplyCap`. `ResizeShard` asserts delta
conservation. `Attest` checks the shard ids are exactly `0..n-1` and writes a
`SupplyAttestation` (outstanding supply vs. the collateral account) for the
regulator.

### 3.2 Transfer (CIP-0056 `TransferFactory_Transfer`)

```mermaid
flowchart TD
  A[Holder exercises TransferFactory_Transfer<br/>with disclosed registry + context] --> B{InstrumentState paused?}
  B -- yes --> X[fail]
  B -- no --> C[sender agreement active & KYC valid?]
  C -- no --> X
  C -- yes --> D[consume inputs: unlocked, own account,<br/>no duplicates; create change]
  D --> E{receiver}
  E -- "burn account<br/>(owner=None, provider=admin, id=burn)" --> R[lock amount for admin →<br/>DepositTransferInstruction IK_Redemption, Pending]
  E -- "self (same owner + account)" --> M[merge/split → Completed]
  E -- "receiver.autoAccept && agreement OK" --> O[one-step: credit receiver → Completed]
  E -- otherwise --> P[lock for receiver →<br/>DepositTransferInstruction Pending]
  P --> P1[receiver Accept: re-checks pause + both agreements]
  P --> P2[receiver Reject / sender Withdraw → funds returned]
  P --> P3[admin Expire after executeBefore → funds returned]
```

All deadlines (`requestedAt`, `executeBefore`, `settlementDeadline`) use
`assertWithinDeadline` and `assertDeadlineExceeded`. These are ledger-time
guards that stay valid for externally signed transactions.

### 3.3 Redemption (two-phase, tied to the core-banking payout)

```mermaid
sequenceDiagram
  autonumber
  participant H as Holder
  participant L as Ledger
  participant ADM as admin
  participant CB as Core banking
  H->>L: Transfer to burn account
  L-->>H: Pending (funds locked to admin)
  ADM->>L: TIA_Custom "Earmark"{coreRef}
  Note over L: status Pending → Earmarked<br/>holder can no longer withdraw
  ADM->>CB: pay out fiat (ref)
  ADM->>L: TransferInstruction_Accept with meta core-banking-ref
  L->>L: archive locked holding, SupplyShard_Retire, SettlementReceipt(RK_Redemption)
  Note over L: completion is allowed while paused,<br/>so a pause cannot strand a paid-out redemption
```

If the payout fails, the admin rejects the redemption and the funds go back to
the holder.

### 3.4 Atomic DvP across two registries (CIP-0112 allocations)

```mermaid
sequenceDiagram
  autonumber
  participant EX as Executor (venue)
  participant ALICE as Alice (buyer)
  participant BOB as Bob (seller)
  participant TWD as BankA registry (TWD-TD)
  participant BND as Bond registry (TWGB-2031)
  EX->>EX: DvpTrade{settlement, legs: 5000 TWD-TD A→B, 5 TWGB B→A}
  EX->>ALICE: DvpAllocationRequest (AllocationRequestV2)
  EX->>BOB: DvpAllocationRequest
  ALICE->>TWD: AllocationFactory_Allocate (locks net outflow 5000)
  BOB->>BND: AllocationFactory_Allocate (locks 5 bonds)
  EX->>EX: DvpTrade_Settle{one batch per admin}
  EX->>TWD: SettlementFactory_SettleBatch
  EX->>BND: SettlementFactory_SettleBatch
  Note over TWD,BND: same transaction, so both legs settle or neither does
```

Each registry's `SettleBatch` checks the following:

- the actors are exactly the settlement's executors;
- every allocation is one of **its own** `DepositAllocation`s, for the same settlement;
- the multiset of authorized leg sides equals the multiset of required sides
  (both sides of every leg, once each, with exact amounts);
- the batch **conserves value**;
- each authorizer's account agreement (from the context) is still active.

After the deadline, the admin can cancel and the owner can withdraw, so funds
are never stuck.

---

## 4. MVP pain points and how they are fixed

| # | MVP problem (`daml/deposit-token`, TS adapters) | Fix in this package | Where |
|---|---|---|---|
| P1 | One `issuer` key mints. Four-eyes and the cap exist only in TypeScript | Maker/checker `MintRequest`. `riskControl` co-signs every holding. The cap is enforced on-ledger per shard | `Issuance`, `Holding`, `Supply` |
| P2 | Owner could burn alone (`Account_Debit`) | No burn choice exists. Redemption is a transfer to the burn account, completed by the bank after the payout | `Registry`, `TransferInstruction` |
| P3 | KYC checked only for the receiver; freeze not in Daml | Sender **and** receiver `AccountAgreement` must be active with valid KYC, re-checked on accept and settle. Freeze, suspend, close and legal hold are on-ledger | `Account` |
| P4 | `readAs issuer`, so it only works on a single node | Explicit disclosure plus a choice context. Holders can be external parties anywhere | `Registry`, §2.3 |
| P5 | `SupplyState` is a single hot contract | `SupplyShard`s with conserved limits and on-demand attestation | `Supply` |
| P6 | Receipts and audit events never archived; adapter scans the whole ACS (O(n)) | `SettlementReceipt.retainUntil` plus `_Expire`. Stale requests, instructions and allocations expire by deadline | `Receipt`, `Issuance`, `TransferInstruction` |
| P7 | No pause in Daml | `InstrumentState`: pause is a single key, unpause needs two. Every movement and mint checks it | `Config` |
| P8 | Expiry checked off-ledger | Ledger-time `assertWithinDeadline` and `assertDeadlineExceeded`, with max TTLs in `Limits` | all |
| P9 | No CIP-0056 support | `HoldingV2`, `TransferInstructionV2`, `AllocationV2`, `AllocationInstructionV2` and `AllocationRequestV2` implemented | `Holding`, `Registry`, `Allocation`, `twdtd-dvp` |
| P10 | DvP and the other use cases simulated in TypeScript | Real on-ledger allocations and atomic multi-registry settlement | `Allocation`, `twdtd-dvp` |
| P11 | Amount precision and duplicate inputs unchecked | `validAmount decimals`, distinct inputs, own-account and unlocked checks; all inputs are consumed, so a replayed transfer conflicts | `Util`, `Holding` |
| P12 | Ad-hoc setup scripts | `InstrumentProposal` launches registry, state, supply and onboarding atomically, accepted by `riskControl` | `Bootstrap` |

### Pause / freeze matrix

| Operation | Paused instrument | Frozen / suspended / KYC-expired account |
|---|---|---|
| Mint approve | ✗ | ✗ (credit fails) |
| Transfer / allocate | ✗ | ✗ (sender) |
| Accept a pending transfer | ✗ | ✗ (either side) |
| Settle a DvP batch | ✗ | ✗ (any authorizer) |
| Reject / withdraw / expire (funds go back to the owner) | ✓ | ✓ |
| Complete an earmarked redemption | ✓ (already paid out) | ✓ |
| Compliance actions, unpause | ✓ | ✓ |

---

## 5. Test suite

```
Dvp.daml        test_dvp_interbank_atomic, test_dvp_unwinds_after_deadline
Lifecycle.daml  mint 4-eyes + per-shard cap, one-step transfer, two-step accept/reject/withdraw,
                self-transfer merge, two-phase redemption, rejected redemption,
                supply attestation + cap management, housekeeping expiry
Security.daml   no single key creates value, owner cannot burn alone, freeze + KYC fail closed,
                KYC expiry, pause, spending rules (duplicates, overspend, fractions,
                wrong actor, legal hold), onboarding requires the owner
```

The last run passed all 17 scenarios (`dpm test`, SDK 3.5.2).

---

## 6. Build and run

```bash
# 1. install the SDK (once)
curl -fsSL https://get.digitalasset.com/install/install.sh | sh -s 3.5.2
export PATH="$HOME/.dpm/bin:$PATH"

# 2. build every package and run the tests
./scripts/build.sh          # = dpm build --all && (cd twdtd-tests && dpm test)
```

Deployment artefacts:

- `twdtd-deposit-token/.daml/dist/twdtd-deposit-token-1.0.0.dar`: upload to the
  participants of the bank and of risk control (and to any holder's
  participant, for validation).
- `twdtd-dvp/.daml/dist/twdtd-dvp-1.0.0.dar`: upload to the venue or executor.

---

## 7. Production notes

- **API DARs**: `vendor/` holds the Token Standard API sources so the project
  builds offline. In production, depend on the **official Splice release DARs**
  instead, because their package ids must match what wallets and other apps
  use. Only the `data-dependencies` paths in each `daml.yaml` change.
- **Key separation**: host `admin`, `riskControl`, `compliance` and `pauser` on
  separate participants or HSM-backed external parties. That keeps the
  four-eyes property real and not just nominal.
- **Registry API**: run a small HTTP service, as in the Splice token-standard
  OpenAPI, that returns the factory, the choice context and the disclosed
  contracts. The bank's PQS or ledger API stream is the read model.
- **Mint idempotency**: `instructionId` and `coreBankingRef` are recorded on
  the request and the receipt. Deduplication against core banking happens in
  the off-ledger maker service, because Daml 3 has no contract keys.
- **Upgrades**: templates use plain records and interface views, so they follow
  SCU rules. Add fields as `Optional`, and keep choice names stable.

## 8. Known limitations (deliberate)

- **No iterated settlement**: allocations reject `nextIterationFunding` and
  `extraTransferLegSides`. Netting is done inside a single batch.
- **No provider accounts**: accounts with `provider = Some _` are rejected,
  except the burn account, because the bank services every account itself.
- **Admin-only redemption completion**: the admin completes a redemption that
  the holder requested and that was earmarked with a core-banking reference.
  If policy requires a second signature here, add `riskControl` to the actors
  check in `TransferInstruction.daml`.
- **Stricter `Allocation_Settle`**: the actors must be admin, risk and the
  executors, so the allocation can only be settled through its registry's
  `SettleBatch`, which runs the batch-wide checks. This is stricter than the
  minimum the standard requires, by design.

Licence: the vendored Splice APIs are Apache-2.0 (see `vendor/.../LICENSE`).
