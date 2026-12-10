# Canton Tokenized Deposit: Reference Implementation

A complete, tested **Daml 3** reference for issuing a bank-grade token on
Canton that conforms to the **Canton Network Token Standard V2**
(CIP-0056 / CIP-0112). The token can be a tokenized deposit, a stablecoin or
a tokenized security, and it includes atomic **DvP** across registries.

It is for teams building a PoC or pilot who want to start from something
that already gets these right:

- authorization
- four-eyes issuance
- KYC and freeze
- pause
- supply control
- expiry
- explicit disclosure
- atomic settlement

Fork it, run `make rename`, and build your use case on top.

```text
make install    # Daml SDK 3.5.2 (dpm)
make build      # all packages
make test       # 21 Daml Script scenarios
make sandbox    # local Canton  (terminal 1)
make demo       # end-to-end demo on the live ledger  (terminal 2)
```

| | |
|---|---|
| **Daml SDK** | 3.5.2 (`dpm`), LF target 2.1, protocol version 35 (no contract keys, no try/catch) |
| **Token Standard** | `splice-api-token-*-v2`: `Holding`, `TransferInstruction`, `Allocation`, `AllocationInstruction`, `AllocationRequest`; `Metadata` V1 |
| **Tested** | 18 test scenarios (39 negative checks) plus the demo; the demo was also run against a real Canton 3.5 sandbox |
| **Tooling** | Makefile, scripts, GitHub Actions CI, SCU upgrade check, vendor refresh, rename |

---

## What you get

| Capability | How |
|---|---|
| **Token Standard V2 holdings** | `DepositHolding` implements `HoldingV2.Holding`, so any CIP-0056 wallet can display and move it |
| **Transfers**: self, direct, offer | `TransferFactory` decides by the receiver's account agreement (`autoAccept`) |
| **Four-eyes issuance** | `MintRequest`: operations proposes, risk control approves; capped per supply shard |
| **Two-phase redemption** | transfer to the burn account → bank earmarks → pays out → completes (or rejects and returns) |
| **KYC'd accounts** | `AccountAgreement` signed by the owner: KYC expiry, freeze/suspend/close, legal hold |
| **Kill switch** | one key pauses; unpausing needs two |
| **Sharded supply cap** | no hot singleton; on-demand supply attestation for supervisors |
| **Regulator visibility** | `supervisors` observe every holding, instruction, allocation and receipt |
| **Atomic DvP** | Token Standard allocations + `SettlementFactory_SettleBatch`; generic `dvp-settlement` app |
| **Multi-participant ready** | wallets use explicit disclosure from the registry API; no `readAs` hacks |
| **Bounded ACS** | receipts, requests, instructions and allocations all expire |

---

## Repository layout

```
canton-tokenized-deposit-reference/
├── Makefile                      # make help
├── multi-package.yaml            # build order for `dpm build --all`
├── LICENSE                       # Apache-2.0
├── .github/workflows/ci.yml      # install SDK → build → test → upload DARs
├── scripts/
│   ├── common.sh                 # shared settings (SDK version, ports, DAR paths)
│   ├── install-sdk.sh            # install dpm at the pinned SDK version
│   ├── build.sh  test.sh  clean.sh
│   ├── sandbox.sh  demo.sh       # local Canton + end-to-end demo
│   ├── upgrade-check.sh          # SCU check against a released DAR
│   ├── vendor-splice-apis.sh     # refresh Token Standard APIs from a Splice ref
│   └── rename.sh                 # make it yours: package names + key prefix
├── docs/
│   ├── ARCHITECTURE.md           # parties, contract map, every flow, topology
│   ├── SECURITY-MODEL.md         # threats T1–T12 → mitigation → test
│   ├── REGISTRY-API.md           # the off-ledger API wallets call
│   ├── CUSTOMIZING.md            # adapt to your use case + production checklist
│   └── DAML-PATTERNS.md          # patterns used, with code pointers
├── vendor/splice-token-standard/ # Token Standard V2 API sources (Apache-2.0)
│
├── deposit-token/                # ── THE REGISTRY (production DAR)
│   └── daml/DepositToken/
│       ├── Types.daml            # InstrumentInfo, statuses, keyPrefix + context keys
│       ├── Util.daml             # guards: actors, amounts, uniqueness, context lookup
│       ├── Config.daml           # InstrumentState: pause / limits
│       ├── Holding.daml          # DepositHolding ⟶ HoldingV2
│       ├── Account.daml          # onboarding role, offer, AccountAgreement
│       ├── Supply.daml           # SupplyControl, SupplyShard, SupplyAttestation
│       ├── Issuance.daml         # MintRequest (maker / checker)
│       ├── TransferInstruction.daml  # ⟶ TransferInstructionV2 (offer + redemption)
│       ├── Allocation.daml       # ⟶ AllocationV2
│       ├── Registry.daml         # TokenRegistry ⟶ Transfer/Allocation/Settlement factories
│       ├── Receipt.daml          # SettlementReceipt with retention
│       └── Bootstrap.daml        # InstrumentProposal → atomic launch
│
├── dvp-settlement/               # ── GENERIC DvP APP (Token Standard interfaces only)
│   └── daml/Dvp/Trade.daml       # DvpTrade, DvpAllocationRequest ⟶ AllocationRequestV2
│
└── deposit-token-tests/          # ── TESTS + DEMO (never to production)
    └── daml/DepositToken/
        ├── Demo.daml             # live-ledger demo (make demo)
        └── Test/
            ├── Setup.daml        # world builder and helpers
            ├── RegistryApi.daml  # executable spec of the registry API
            ├── Lifecycle.daml    # mint, transfers, merge, redemption, supply, expiry
            ├── Security.daml     # T1–T9: everything that must fail, fails
            ├── Disclosure.daml   # wallet flow with explicit disclosure only
            └── Dvp.daml          # atomic cross-registry DvP + unwind
```

---

## Architecture in one picture

```mermaid
flowchart LR
  subgraph Wallets
    W[Holder wallet<br/>external party]
  end
  subgraph Issuer["Issuer"]
    API[Registry API<br/>context + disclosures]
    REG[TokenRegistry<br/>Transfer · Allocation · Settlement factories]
    ST[InstrumentState<br/>pause · limits]
    AG[AccountAgreements<br/>KYC · freeze]
    SUP[SupplyControl + Shards<br/>cap]
    MR[MintRequest<br/>maker → checker]
  end
  H[(DepositHolding<br/>HoldingV2 UTXOs)]
  DVP[dvp-settlement<br/>any CIP-0112 registry]

  W -- 1 get factory + context --> API
  W -- 2 exercise with disclosures --> REG
  REG -. fetch .-> ST & AG
  REG -- consume / create --> H
  MR -- issue --> SUP
  MR -- credit --> AG --> H
  DVP -- SettleBatch --> REG
```

Full diagrams for every flow are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Quick start

Prerequisites: Linux or macOS (or WSL), `curl`, `make`, and Java 21 (for
`dpm test`, `sandbox` and `script`).

```bash
make install                  # once: installs dpm + SDK 3.5.2 into ~/.dpm
export PATH="$HOME/.dpm/bin:$PATH"
make build test
```

Run it on a real (local) Canton ledger:

```bash
make sandbox                  # terminal 1, wait for "Canton sandbox is ready."
make demo                     # terminal 2
```

```
1/5 launch instrument (issuer proposes, risk control accepts)
2/5 four-eyes mint: 1,000.00 to Alice
3/5 Alice -> Bob 250.00 via the registry API (explicit disclosure)
4/5 Bob accepts
5/5 balances
  Alice 750.0 | Bob 250.0 | supply 1000.0
DepositToken.Demo:demo SUCCESS
```

The demo uses fixed party hints, so restart the sandbox before running it
again.

### All make targets

| Target | Does |
|---|---|
| `make install` | install the pinned SDK |
| `make build` / `test` / `all` | build every package / run the suite / both (CI) |
| `make sandbox` / `demo` | local Canton / demo against it |
| `make rename ORG=acme PREFIX=registry.acme.com/` | make the project yours |
| `make vendor REF=<splice tag>` | refresh the Token Standard API sources |
| `make upgrade-check OLD=old.dar` | SCU compatibility check before release |
| `make clean` | remove build output |

---

## Test suite

| Module | Scenarios |
|---|---|
| `Lifecycle` | four-eyes mint and per-shard cap · one-step transfer · two-step accept/reject/withdraw · self-transfer merge · two-phase redemption · rejected redemption · supply attestation and cap management · housekeeping expiry |
| `Security` | no single key creates value · owner cannot burn alone · freeze and KYC fail closed · KYC expiry · pause · spending rules (duplicates, overspend, precision, wrong actor, legal hold) · onboarding needs the owner |
| `Disclosure` | full wallet transfer + accept with **explicit disclosure only**; the same command without disclosure is rejected |
| `Dvp` | atomic DvP across two registries (partial or foreign batches rejected) · unwind after the deadline |

Each security test names the threat it covers; see
[docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md).

---

## Adapting it

Start with [docs/CUSTOMIZING.md](docs/CUSTOMIZING.md). In short:

1. `make rename ORG=<you> PREFIX=<registry.you.com/>`. Package names must
   be unique on a network.
2. Pick instrument parameters at launch: id, decimals, cap, shards,
   supervisors and TTLs. There are no code changes for a new currency or
   instrument.
3. Add your features test-first. Follow the rules in CUSTOMIZING §4: fetch
   shared state, use ledger-time deadlines, sign value with both keys.
4. Implement the registry API ([docs/REGISTRY-API.md](docs/REGISTRY-API.md)).
   `Test/RegistryApi.daml` is its executable spec.
5. Before production: build against the Splice release DARs your network
   runs, separate the keys, and work through the production checklist.

---

## Status and disclaimer

This is a **reference implementation** for learning, prototyping and as a
starting point for pilots. It has not been audited. Review it, adapt it to
your regulatory requirements, and have it independently assessed before
handling real value.

## License

Apache-2.0 (see [LICENSE](LICENSE)). The vendored Token Standard API
sources in `vendor/` are Apache-2.0, © Digital Asset (Switzerland) GmbH and
its affiliates.
