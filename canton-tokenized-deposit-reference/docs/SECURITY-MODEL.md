# Security model

This reference is built around the mistakes that tokenized-deposit pilots
commonly make. Each threat below has:

- the **mitigation**, enforced by the ledger rather than by off-ledger code;
- the **module** that enforces it;
- the **test** that proves it.

Tests are in `deposit-token-tests/daml/DepositToken/Test/`, and the threat
ids (T1…T12) appear in their comments.

## Threats and mitigations

| # | Threat / common pitfall | Mitigation | Enforced in | Proven by |
|---|---|---|---|---|
| T1 | **A single key mints.** A credit choice controlled by the issuer alone lets whoever holds issuer `actAs` (often an automation relayer) mint up to the cap. | Maker/checker `MintRequest`: admin proposes, `riskControl` approves. Every `DepositHolding` is signed by admin, risk and owner. | `Issuance`, `Holding`, `Account` | `Security:test_no_single_key_creates_value`, `Lifecycle:test_mint_is_four_eyes_and_capped_per_shard` |
| T2 | **The owner burns alone.** A debit or burn choice the owner can exercise breaks *supply = deposit liability*. | No burn choice. Redemption is a transfer to the burn account; the bank earmarks it, pays out, then completes it. | `Registry`, `TransferInstruction` | `Security:test_owner_cannot_burn_alone`, `Lifecycle:test_redemption_two_phase` |
| T3 | **KYC on one side only; freeze off-ledger.** | Sender **and** receiver agreements must be active, checked again on accept and on settle. Freeze, suspend, close and legal hold are on-ledger. Changing an agreement recreates it, so in-flight commands fail closed. | `Account`, `Registry`, `TransferInstruction`, `Allocation` | `Security:test_freeze_and_kyc_fail_closed` |
| T4 | **KYC expiry depends on a batch job.** | `kycValidUntil` checked against ledger time on every movement. | `Account` | `Security:test_kyc_expiry_blocks_movement` |
| T5 | **No kill switch, or one that anyone can flip back.** | `InstrumentState`: `pauser` pauses alone; unpause needs admin + risk. Every mint and movement checks it. | `Config` | `Security:test_pause_blocks_issuance_and_movement` |
| T6 | **Supply cap enforced in application code; a single hot supply contract.** | `SupplyShard_Issue` enforces `issued ≤ limit`; `SupplyControl` enforces `Σ limits ≤ cap` with delta-conserving resizes. Attestation for supervisors. | `Supply` | `Lifecycle:test_supply_attestation_and_cap_management` |
| T7 | **Expiry checked off-ledger.** A stale instruction executes late. | `assertWithinDeadline` / `assertDeadlineExceeded` (ledger time, safe for external signing) on `executeBefore`, `settlementDeadline` and `expiresAt`; maximum TTLs in `Limits`. | all | `Lifecycle:test_housekeeping_expiry`, `Dvp:test_dvp_unwinds_after_deadline` |
| T8 | **Spending someone else's, locked, or duplicated inputs; precision abuse.** | Inputs must be your own, unlocked, distinct, and of this instrument. All inputs are consumed, so a replay conflicts. Amounts must be positive multiples of 10^-decimals. | `Holding`, `Util`, `Registry` | `Security:test_spending_rules` |
| T9 | **Accounts opened without the customer.** | Propose-accept: compliance offers, the owner signs. | `Account` | `Security:test_onboarding_requires_owner` |
| T10 | **`readAs issuer` visibility hack.** It only works on one participant and couples holders to the bank's node. | Explicit disclosure plus `ChoiceContext` from the registry API. Holders can be external parties anywhere. | `Registry`, `Types` | `Disclosure:test_wallet_transfer_with_explicit_disclosure` |
| T11 | **Unbounded ACS.** Receipts and audit events are never archived, and services scan O(history). | `SettlementReceipt.retainUntil` plus `_Expire`. Requests, instructions and allocations expire. History lives in the update stream or PQS. | `Receipt`, `Issuance`, `TransferInstruction`, `Allocation` | `Lifecycle:test_housekeeping_expiry` |
| T12 | **DvP legs settle separately, or partially.** | One transaction across registries. Exact multiset match of leg sides, conservation, executor-only settlement, owner withdraw after the deadline. | `Allocation`, `Registry`, `Dvp.Trade` | `Dvp:test_dvp_interbank_atomic`, `Dvp:test_dvp_unwinds_after_deadline` |

## Pause and freeze matrix

| Operation | Paused instrument | Frozen / suspended / KYC-expired account |
|---|---|---|
| Mint approve | ✗ | ✗ (credit fails) |
| Transfer / allocate | ✗ | ✗ (sender) |
| Accept a pending transfer | ✗ | ✗ (either side) |
| Settle a DvP batch | ✗ | ✗ (any authorizer) |
| Earmark a redemption | ✗ | n/a |
| Reject / withdraw / expire (funds go back to the owner) | ✓ | ✓ |
| Complete an earmarked redemption | ✓ (already paid out) | ✓ |
| Compliance actions, unpause | ✓ | ✓ |

The design principle: when something is wrong, value can only flow **back to
its owner**, never forward.

## Authorization at a glance

```
DepositHolding         signatory admin, riskControl, owner     observer supervisors, lock holders
AccountAgreement       signatory admin, riskControl, compliance, owner
MintRequest            signatory admin                         approve: riskControl
InstrumentState        signatory admin, riskControl            Pause: pauser · Unpause: admin+risk
SupplyControl/Shard    signatory admin, riskControl
TransferInstruction    signatory admin, riskControl, sender
Allocation             signatory admin, riskControl, owner     observer executors, supervisors
TokenRegistry          signatory admin, riskControl            (wallets see it only by disclosure)
```

A factory choice runs with the authority of the factory's signatories
(admin + risk) and its controller (the holder). That is how a holder's
transfer can create a holding signed by the bank without the bank being
online, but only through code paths that perform every check above.

## Residual risks and deliberate choices

- **Redemption completion is admin-only.** It is gated by the holder's
  request, the earmark and a core-banking reference. If your policy needs
  four eyes here too, add `riskControl` to the actors check in
  `TransferInstruction.daml`.
- **Mint idempotency is off-ledger.** Daml 3 has no contract keys. The
  `instructionId` and core-banking reference are recorded on the request and
  the receipt, and the maker service must deduplicate against core banking
  before it creates a `MintRequest`.
- **Key separation is operational.** The four-eyes property is only real if
  `admin` and `riskControl` are controlled by different people and systems:
  separate participants or HSM-backed external-party keys.
- **Supervisor visibility is by observer.** Supervisors see every movement
  of the instrument. If a jurisdiction requires less, remove them from the
  holding observers and give them access to attestations and receipts only.
- **Vendored API DARs.** Build against the Splice release DARs your network
  uses. Package ids must match the ones wallets resolve.
