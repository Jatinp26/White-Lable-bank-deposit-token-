# Registry API (off-ledger)

A Token Standard registry is **two things**:

1. the on-ledger contracts (`deposit-token`);
2. a small HTTP service, run by the issuer, that tells wallets **which
   factory to call** and gives them the **choice context** and **disclosed
   contracts** they need.

Wallets are not stakeholders on the factory, the instrument state or other
people's account agreements, so they cannot submit a Token Standard choice
without (2).

The endpoint paths and payload shapes below are those of the **Splice
token-standard OpenAPI specs** (`token-standard/splice-api-token-*-v2/openapi/`
in the Splice repository). Check them against the Splice release your
network runs.

The executable specification of what each endpoint must return is
`deposit-token-tests/daml/DepositToken/Test/RegistryApi.daml`. The tests and
the live demo use it to submit with **disclosure only**, with no `readAs`.

## Endpoints

| Endpoint | Used before | Returns (`choiceContextData` keys → contract) | Disclosed contracts |
|---|---|---|---|
| `GET /registry/metadata/v1/info`, `…/instruments`, `…/instruments/{id}` | listing | instrument metadata (`TokenRegistry.meta`, `decimals`, supply) | n/a |
| `POST /registry/transfer-instruction/v2/transfer-factory` | `TransferFactory_Transfer` | `instrument-state`, `sender-account`, `receiver-account`¹ | `TokenRegistry`, `InstrumentState`, the agreements |
| `POST /registry/transfer-instruction/v2/{id}/choice-contexts/accept` | `TransferInstruction_Accept` | `instrument-state`, `sender-account`, `receiver-account` (redemption: `supply-shard`) | the above + the **locked holding**² |
| `POST /registry/transfer-instruction/v2/{id}/choice-contexts/reject` | `TransferInstruction_Reject` | none | the locked holding |
| `POST /registry/transfer-instruction/v2/{id}/choice-contexts/withdraw` | `TransferInstruction_Withdraw` | none | n/a (the sender sees it) |
| `POST /registry/allocation-instruction/v2/allocation-factory` | `AllocationFactory_Allocate` | `instrument-state`, `sender-account` | `TokenRegistry`, `InstrumentState`, the agreement |
| `POST /registry/allocation/v2/settlement-factory` | `SettlementFactory_SettleBatch` | `instrument-state`, `account/<party>/<accountId>` for every authorizer | `TokenRegistry`, `InstrumentState`, the agreements (executors already observe the allocations) |
| `POST /registry/allocations/v2/{id}/choice-contexts/withdraw`, `…/cancel` | `Allocation_Withdraw` / `_Cancel` | none | the allocation, its locked holding |

¹ Omitted for self-transfers and redemptions (receiver = burn account).
² The receiver is not a stakeholder on the sender's locked holding, but
accepting consumes it. Forgetting this disclosure is the most common
integration bug, and `Disclosure.daml` shows it.

All keys are prefixed with `DepositToken.Types.keyPrefix` (default
`registry.example.com/`; change it with `scripts/rename.sh`).

### `transferKind`

The transfer-factory response includes `transferKind`, so wallets can show
the user what will happen. Compute it exactly as the contract decides:

| Condition | `transferKind` |
|---|---|
| receiver = sender (same account) | `self` |
| receiver's `AccountAgreement.autoAccept` and the agreement is active | `direct` |
| otherwise | `offer` |

## Response shape (from the Splice spec)

```jsonc
// POST /registry/transfer-instruction/v2/transfer-factory
{
  "factoryId": "00a1…",                 // TokenRegistry contract id
  "transferKind": "offer",              // self | direct | offer
  "choiceContext": {
    "choiceContextData": {              // ExtraArgs.context.values
      "values": {
        "registry.example.com/instrument-state": { "tag": "AV_ContractId", "value": "00b2…" },
        "registry.example.com/sender-account":   { "tag": "AV_ContractId", "value": "00c3…" },
        "registry.example.com/receiver-account": { "tag": "AV_ContractId", "value": "00d4…" }
      }
    },
    "disclosedContracts": [
      {
        "templateId": "<pkg-id>:DepositToken.Registry:TokenRegistry",
        "contractId": "00a1…",
        "createdEventBlob": "CgMy…",    // forwarded unchanged from the Ledger API
        "synchronizerId": "global-domain::1220…"
      }
      // … InstrumentState, AccountAgreements
    ]
  }
}
```

## Implementation notes

- **Read model.** Serve from the issuer participant's Ledger API (active
  contracts with `includeCreatedEventBlob`) or from PQS. The admin party sees
  every contract it needs.
- **Authenticate the caller.** Choice contexts are not secret (holders could
  learn the agreement ids anyway), but rate-limit the endpoints and never
  return another customer's agreement except as the receiver of a transfer
  the caller initiates.
- **Freshness.** A context can go stale: for example, the agreement is
  recreated by a freeze. The command then fails, which is correct
  (fail closed). Wallets should fetch a fresh context and retry once.
- **Shard choice.** For redemption accept, pick the `supply-shard`
  deterministically, e.g. by hash of the instruction id, to spread load.
- **No per-call state.** The answer depends only on ledger state and request
  parameters, so the service can scale horizontally.
