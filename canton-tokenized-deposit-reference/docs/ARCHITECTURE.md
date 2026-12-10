# Architecture

This document explains **who** the parties are, **what** contracts exist,
and **how** value moves. Security reasoning is in
[SECURITY-MODEL.md](SECURITY-MODEL.md). The off-ledger API the wallets call
is in [REGISTRY-API.md](REGISTRY-API.md).

- [1. Packages](#1-packages)
- [2. Parties and trust model](#2-parties-and-trust-model)
- [3. Contract map](#3-contract-map)
- [4. Flows](#4-flows)
  - [4.1 Instrument launch](#41-instrument-launch)
  - [4.2 Account opening](#42-account-opening)
  - [4.3 Issuance (four-eyes mint)](#43-issuance-four-eyes-mint)
  - [4.4 Transfer](#44-transfer-cip-0056-transferfactory_transfer)
  - [4.5 Redemption](#45-redemption-two-phase)
  - [4.6 Atomic DvP across registries](#46-atomic-dvp-across-registries-cip-0112-allocations)
- [5. Contention and scaling](#5-contention-and-scaling)
- [6. Deployment topology](#6-deployment-topology)

---

## 1. Packages

```mermaid
flowchart BT
  subgraph vendor["vendor/ — Canton Token Standard APIs (interfaces only)"]
    META[metadata-v1]
    HOLD[holding-v2]
    TI[transfer-instruction-v2]
    AL[allocation-v2]
    AI[allocation-instruction-v2]
    AR[allocation-request-v2]
  end
  REG["deposit-token<br/><b>registry</b> (templates)"]
  DVP["dvp-settlement<br/><b>generic DvP app</b>"]
  TST["deposit-token-tests<br/>tests + demo + registry-API model"]
  REG --> META & HOLD & TI & AL & AI
  DVP --> META & HOLD & AL & AI & AR
  TST --> REG & DVP
```

| Package | Upload to | Depends on |
|---|---|---|
| `deposit-token` | issuer and risk-control participants (and holders' participants for validation) | Token Standard APIs only |
| `dvp-settlement` | the executor or venue participant | Token Standard APIs only, **not** `deposit-token` |
| `deposit-token-tests` | sandbox or dev ledger only | both of the above plus `daml-script` |

`dvp-settlement` does not depend on the registry, and this is intentional. The
same DvP app settles your token against any other CIP-0112 instrument:
another bank's deposit token, a tokenized bond, or Canton Coin.

---

## 2. Parties and trust model

```mermaid
flowchart LR
  subgraph Issuer["Issuing institution"]
    ADM["admin<br/><i>operations</i><br/>instrument admin, registry API"]
    RISK["riskControl<br/><i>treasury / risk</i><br/>4-eyes co-signatory"]
    CMP["compliance<br/><i>KYC / AML</i><br/>accounts, freeze, legal hold"]
    PAU["pauser<br/><i>incident desk</i><br/>can only pause"]
  end
  SUP["supervisors<br/><i>regulator / auditor</i><br/>observer on everything"]
  H1["Holder A<br/>(external party, own key)"]
  H2["Holder B"]
  EXE["Executor<br/>(venue / clearing)"]

  ADM -- "co-signs every holding" --- RISK
  CMP -- "co-signs account agreements" --- ADM
  H1 -- "signs own holdings + agreement" --- ADM
  SUP -. observes .- ADM
  EXE -. "settles allocations" .- ADM
```

| Party | Can do alone | Cannot do alone |
|---|---|---|
| `admin` | propose a mint; earmark and complete a redemption the holder requested; expire stale contracts; close accounts | create tokens, change the cap, unpause, move anyone's holdings |
| `riskControl` | approve or reject mint requests | initiate a mint, touch holdings |
| `compliance` | offer accounts, freeze/suspend, renew KYC, place a legal hold | create value, move funds |
| `pauser` | **pause** the instrument | unpause (needs `admin` + `riskControl`) |
| holder | transfer, allocate, withdraw own pending instructions, request redemption | burn, mint, bypass KYC or freeze, spend locked funds |
| `supervisors` | read: observers on every holding, agreement, receipt and attestation | anything (they control no choices) |

`InstrumentInfo{admin, riskControl, id, decimals, supervisors}` is carried
by every value-bearing contract, so signatories and observers are always
derived from the contract's own payload.

---

## 3. Contract map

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
  class OnboardingRole {
    delegation: compliance may offer accounts
  }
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

  TokenRegistry ..> InstrumentState : fetch (context)
  TokenRegistry ..> AccountAgreement : fetch (context)
  TokenRegistry --> DepositHolding : consume / create
  TokenRegistry --> DepositTransferInstruction : create
  TokenRegistry --> DepositAllocation : create
  OnboardingRole --> AccountAgreement : offer → accept
  SupplyControl "1" --> "n" SupplyShard : sizes
  SupplyControl --> SupplyAttestation : Attest
  MintRequest --> SupplyShard : Issue
  MintRequest --> AccountAgreement : Credit
  MintRequest --> SettlementReceipt
  DepositTransferInstruction --> SupplyShard : Retire (redemption)
  DepositTransferInstruction --> SettlementReceipt
  AccountAgreement --> DepositHolding : Credit (only path that creates a holding)
```

| Module | Templates | Token Standard interface |
|---|---|---|
| `Types` | (types, keys) | n/a |
| `Util` | (guards) | n/a |
| `Config` | `InstrumentState` | n/a |
| `Holding` | `DepositHolding` | `HoldingV2.Holding` |
| `Account` | `OnboardingRole`, `AccountOpeningOffer`, `AccountAgreement` | n/a |
| `Supply` | `SupplyControl`, `SupplyShard`, `SupplyAttestation` | n/a |
| `Issuance` | `MintRequest` | n/a |
| `TransferInstruction` | `DepositTransferInstruction` | `TransferInstructionV2.TransferInstruction` |
| `Allocation` | `DepositAllocation` | `AllocationV2.Allocation` |
| `Registry` | `TokenRegistry` | `TransferFactory`, `AllocationFactory`, `SettlementFactory` |
| `Receipt` | `SettlementReceipt` | n/a |
| `Bootstrap` | `InstrumentProposal` | n/a |
| `Dvp.Trade` (dvp-settlement) | `DvpTrade`, `DvpAllocationRequest` | `AllocationRequestV2.AllocationRequest` |

---

## 4. Flows

### 4.1 Instrument launch

```mermaid
sequenceDiagram
  participant ADM as admin
  participant RISK as riskControl
  participant L as Ledger
  ADM->>L: create InstrumentProposal{inst, pauser, compliance, limits, supplyCap, shardLimits}
  RISK->>L: InstrumentProposal_Accept
  L-->>RISK: InstrumentLaunch{registryCid, stateCid, supplyCid, shardCids, onboardingCid}
  Note over L: one transaction: TokenRegistry, InstrumentState,<br/>SupplyControl + N SupplyShards, OnboardingRole
```

### 4.2 Account opening

```mermaid
sequenceDiagram
  participant CMP as compliance
  participant H as Holder
  participant L as Ledger
  CMP->>L: OnboardingRole_OfferAccount{owner, accountId, kycRef, kycValidUntil, termsHash, autoAccept}
  L-->>H: AccountOpeningOffer
  H->>L: AccountOpeningOffer_Accept
  L-->>H: AccountAgreement (signed by admin, risk, compliance, owner)
```

The agreement does three jobs:

- it is the KYC attestation, with an expiry;
- it is the receiver's pre-approval for one-step transfers (`autoAccept`);
- it carries the owner's authority for compliance actions on their holdings,
  such as a legal hold.

### 4.3 Issuance (four-eyes mint)

```mermaid
sequenceDiagram
  autonumber
  participant CB as Core banking
  participant ADM as admin (maker)
  participant RISK as riskControl (checker)
  participant L as Ledger
  CB->>ADM: fiat deposit moved to collateral account (ref CB-123)
  ADM->>L: create MintRequest{owner, accountId, amount, instructionId, coreBankingRef, expiresAt}
  Note over L: signatory admin only, so it creates nothing of value
  RISK->>L: MintRequest_Approve{stateCid, shardCid, agreementCid}
  L->>L: InstrumentState live (not paused)
  L->>L: SupplyShard_Issue (issued + amount ≤ shard.limit)
  L->>L: AccountAgreement_Credit (active, KYC valid)
  L-->>RISK: DepositHolding + SettlementReceipt(RK_Mint)
```

### 4.4 Transfer (CIP-0056 `TransferFactory_Transfer`)

```mermaid
flowchart TD
  A[Wallet: POST transfer-factory → factory + context + disclosures] --> B[Holder exercises TransferFactory_Transfer]
  B --> C{InstrumentState paused?}
  C -- yes --> X[fail]
  C -- no --> D{sender agreement active & KYC valid?}
  D -- no --> X
  D -- yes --> E[consume inputs: unlocked, own account,<br/>distinct; create change]
  E --> F{receiver}
  F -- "burn account<br/>(owner=None, provider=admin, id=burn)" --> R[lock for admin →<br/>DepositTransferInstruction IK_Redemption, Pending]
  F -- "self: same owner + account" --> M[merge / split → Completed]
  F -- "receiver.autoAccept and agreement OK" --> O[direct: credit receiver → Completed]
  F -- otherwise --> P[offer: lock for receiver →<br/>DepositTransferInstruction Pending]
  P --> P1[receiver Accept: re-checks pause + both agreements]
  P --> P2[receiver Reject / sender Withdraw → funds returned]
  P --> P3[admin Expire after executeBefore → funds returned]
```

The three outcomes match the registry API's `transferKind`: `self`, `direct`
and `offer`.

### 4.5 Redemption (two-phase)

```mermaid
sequenceDiagram
  autonumber
  participant H as Holder
  participant L as Ledger
  participant ADM as admin
  participant CB as Core banking
  H->>L: Transfer to the burn account
  L-->>H: Pending (funds locked to admin)
  ADM->>L: TIA_Custom "earmark" {coreRef}
  Note over L: Pending → Earmarked<br/>the holder can no longer withdraw
  ADM->>CB: pay out fiat (ref)
  ADM->>L: TransferInstruction_Accept, meta core-banking-ref
  L->>L: archive locked holding, SupplyShard_Retire, SettlementReceipt(RK_Redemption)
  Note over L: allowed while paused, so a paid-out<br/>redemption can never be stranded
```

If the payout fails, the admin rejects the redemption and the funds go back
to the holder.

### 4.6 Atomic DvP across registries (CIP-0112 allocations)

```mermaid
sequenceDiagram
  autonumber
  participant EX as Executor
  participant A as Alice (buyer)
  participant B as Bob (seller)
  participant CASH as Bank registry (USD-TD)
  participant BOND as Depository registry (BOND-2031)
  EX->>EX: DvpTrade{settlement, legs: 5000 USD-TD A→B, 5 BOND B→A}
  EX->>A: DvpAllocationRequest (AllocationRequestV2)
  EX->>B: DvpAllocationRequest
  A->>CASH: AllocationFactory_Allocate (locks net outflow 5000)
  B->>BOND: AllocationFactory_Allocate (locks 5)
  EX->>EX: DvpTrade_Settle{one batch per admin}
  EX->>CASH: SettlementFactory_SettleBatch
  EX->>BOND: SettlementFactory_SettleBatch
  Note over CASH,BOND: one Canton transaction, so all legs move or none do
```

Each registry's `SettleBatch` checks the following:

- the actors are exactly the settlement's executors;
- every allocation is one of its own, for this settlement;
- the authorized leg sides equal the required sides, as an exact multiset;
- the batch conserves value;
- every authorizer's account agreement is still active.

The executors can cancel at any time. After the deadline the admin can
cancel and the owner can withdraw, so funds are never stuck.

---

## 5. Contention and scaling

| Contract | Access pattern | Why it does not contend |
|---|---|---|
| `TokenRegistry` | fetched (disclosed) | never consumed by movements |
| `InstrumentState` | fetched | only pause and limit changes consume it |
| `AccountAgreement` | fetched; `_Credit` is nonconsuming | status changes recreate it, which deliberately fails in-flight commands |
| `SupplyShard` | consumed by mint and redemption | N shards. Spread mints across shards (e.g. hash of the account) |
| `SupplyControl` | consumed only when resizing or changing the cap | cold |
| `DepositHolding` | UTXO | per holder; wallets merge with self-transfers |
| `SettlementReceipt` | created; archived after `retainUntil` | keeps the ACS bounded |

A shard's `issued` may go negative when redemptions retire on a different
shard than the mints. Only the sum is the supply. Each shard still enforces
`issued ≤ limit`, so `Σ issued ≤ Σ limit ≤ supplyCap` holds.

---

## 6. Deployment topology

```mermaid
flowchart LR
  subgraph P1["Issuer participant"]
    ADMp[admin] --- CMPp[compliance] --- PAUp[pauser]
    API["Registry API service<br/>(reads ledger / PQS)"]
  end
  subgraph P2["Risk-control participant<br/>(separate operator / HSM)"]
    RISKp[riskControl]
  end
  subgraph P3["Wallet provider participant(s)"]
    W1["holders (external parties)"]
  end
  subgraph P4["Supervisor participant"]
    SUPp[supervisors]
  end
  subgraph P5["Venue participant"]
    EXEp[executor + dvp-settlement DAR]
  end
  SYNC((Global / private<br/>synchronizer))
  P1 & P2 & P3 & P4 & P5 --- SYNC
  W1 -. HTTPS .-> API
```

The demo and the tests run everything on one participant. The contracts
do not assume a single participant: holders authorize with their own keys
and see the registry only through explicit disclosure
(`DepositToken.Test.Disclosure`).
