# Daml patterns used (and where to find them)

A study guide: each pattern, why it is used here, and the exact place in the
code.

| Pattern | What it solves | Where |
|---|---|---|
| **Propose–accept** | Multi-party contracts need every signatory's consent. Nobody can sign for someone else. | `Bootstrap.InstrumentProposal` (admin → risk), `Account.AccountOpeningOffer` (compliance → owner) |
| **Delegation (role contract)** | Give a party a narrow, standing power instead of sharing keys. | `Account.OnboardingRole`: compliance may offer accounts, with authority delegated by admin + risk |
| **Authorization token** | A contract that carries a party's prior consent, so later actions do not need them online. | `Account.AccountAgreement`: the owner's signature lets the registry credit them and lets compliance place legal holds |
| **Maker–checker** | Four-eyes approval bound to exact parameters. | `Issuance.MintRequest` → `MintRequest_Approve` |
| **Interface implementation** | Interoperability: wallets and apps code against the Token Standard, not your templates. | `Holding` (HoldingV2), `TransferInstruction`, `Allocation`, `Registry` (3 factories) |
| **Factory + choice context + explicit disclosure** | Non-stakeholders exercise choices on contracts they cannot see; reference data is passed by id. | `Registry` + `Types` keys + `Test.RegistryApi` |
| **UTXO with locks** | Holdings are immutable; spending archives inputs and creates outputs and change. Locks (`H.Lock`) make funds unspendable except by the lock holders. | `Holding.consumeUnlocked`, `mkLock`, `mkChange` |
| **Fetch, don't consume, shared state** | Contention avoidance: shared reference contracts are only fetched. Changing them makes in-flight commands fail closed. | `Config.fetchLiveState`, `Account.fetchActiveAgreement` |
| **Sharded counters** | Remove a hot singleton while keeping a global invariant. | `Supply.SupplyControl` + `SupplyShard` (delta-conserving resize) |
| **Two-phase cross-system commit** | Safely couple on-ledger state with an off-ledger payment. | `TransferInstruction` redemption: `Pending → Earmarked → Accept/Reject` |
| **Ledger-time deadlines** | Expiry that is valid for externally signed (prepared) transactions. | `assertWithinDeadline` / `assertDeadlineExceeded` throughout |
| **Kill switch with asymmetric control** | Fast to stop, hard to restart. | `Config.InstrumentState_Pause` (pauser) / `_Unpause` (admin + risk) |
| **Batch exactness and conservation** | Atomic multi-leg settlement cannot be partially satisfied or inflated. | `Registry.settleBatchImpl` (`LegSideKey` multiset equality, Σ in = Σ out) |
| **Retention and housekeeping** | Bounded active contract set. | `Receipt.SettlementReceipt_Expire`, `*_Expire` choices |
| **App independent of the registry** | A generic app depends only on interfaces, so it composes with any registry. | `dvp-settlement` (no dependency on `deposit-token`) |

## Daml 3 specifics worth knowing

- **No contract keys and no try/catch** (protocol version 35). Uniqueness
  and idempotency are enforced by the off-ledger service or by consuming a
  unique contract. Errors abort the whole transaction.
- **LF target 2.1** to match the Token Standard API packages
  (`build-options: --target=2.1`).
- **Interface instance methods** take the contract id as a first argument
  (`transferFactory_transferImpl _self arg`).
- **`*ExtraObservers`** methods (`= observer this`) decide who is informed
  of each Token Standard choice.
- **Explicit disclosure in Daml Script**: `queryDisclosure` +
  `submit (actAs p <> discloseMany ds)`. See `Test/RegistryApi.daml`.
- **Upgrades (SCU)**: package name plus version form a lineage. Check with
  `dpm upgrade-check --both old.dar new.dar` (`make upgrade-check`).
