# Canton：TWD-TD 代幣標準 V2 registry

Canton 帳本上的新臺幣存款代幣（TWD-TD）依 **Canton Network Token Standard V2（CIP-0056／CIP-0112）** 實作。每一筆持有都是標準的 `Holding`，任何符合 CIP-0056 的錢包、交易所或 DvP 應用都能直接持有、轉帳、圈存與結算，不需要為本行另做整合。

鑄造雙人控管、KYC、凍結、暫停、發行上限、到期、DvP 原子性等控制，原本有一部分只在 TypeScript（鏈下）檢查，現在全部由帳本強制執行。

| 項目 | 內容 |
|---|---|
| Daml SDK | 3.5.2（`dpm`），LF target 2.1（與代幣標準 API 套件相同），protocol version 35（無 contract key、無 try/catch） |
| 代幣標準介面 | `HoldingV2`、`TransferInstructionV2`、`AllocationV2`、`AllocationInstructionV2`、`AllocationRequestV2`；`MetadataV1` |
| 套件 | `twdtd-deposit-token`（registry）、`twdtd-dvp`（通用 DvP）、`twdtd-tests`（Daml Script 測試與 LocalNet 初始化） |
| 驗證 | 23 個 Daml Script 測試（39 項必須失敗的檢查）；TypeScript 單元測試；對 Canton 3.5 LocalNet（私有 synchronizer `deposits`）執行端對端測試 |

---

## 1. 目錄結構

```
daml/
├── multi-package.yaml               # dpm build --all 依相依順序建置
├── vendor/splice-token-standard/    # 代幣標準 V2 介面原始碼（Apache-2.0，Splice）
├── twdtd-deposit-token/             # registry（正式 DAR）
│   └── daml/TwdTd/
│       ├── Types.daml               # InstrumentInfo、狀態、choice-context／metadata 鍵（keyPrefix）
│       ├── Util.daml                # 檢查函式：actors、金額精度、重複、context 讀取
│       ├── Config.daml              # InstrumentState：暫停／恢復、時限
│       ├── Holding.daml             # DepositHolding ⟶ HoldingV2
│       ├── Account.daml             # 開戶委任、開戶提案、AccountAgreement（KYC／凍結／法律扣押）
│       ├── Supply.daml              # SupplyControl、SupplyShard（分片上限）、SupplyAttestation
│       ├── Issuance.daml            # MintRequest（經辦 issuer ／ 覆核 riskControl）
│       ├── TransferInstruction.daml # ⟶ TransferInstructionV2（待收款、兩階段贖回）、轉帳收據
│       ├── Allocation.daml          # ⟶ AllocationV2
│       ├── Registry.daml            # TokenRegistry ⟶ 三個 factory；TokenRegistry_Redeem
│       ├── Receipt.daml             # SettlementReceipt（保留期限）
│       └── Bootstrap.daml           # InstrumentProposal → 一筆交易建立整個工具
├── twdtd-dvp/daml/TwdTd/Dvp/Trade.daml   # DvpTrade、DvpAllocationRequest ⟶ AllocationRequestV2
└── twdtd-tests/daml/TwdTd/
    ├── LocalNet.daml                # LocalNet 初始化（party、使用者、工具、帳戶）
    ├── Demo.daml
    └── Test/                        # Lifecycle、Security、BankOps、Disclosure、Dvp、RegistryApi、Setup
```

TypeScript 端：

| 檔案 | 作用 |
|---|---|
| `src/chains/canton/registry.ts` | 發行行的 registry 讀取（choice context＋disclosure）與指令組裝（鑄造、轉帳、贖回、收款） |
| `src/chains/canton/adapter.ts` | 主流程 `CantonLiveAdapter`（CSI → 代幣標準 choice；relayer 與風控兩個 Ledger API 使用者） |
| `src/chains/canton/ledgerClient.ts` | JSON Ledger API v2：submit-and-wait（含 `disclosedContracts`）、active-contracts（template／interface 篩選、created-event blob） |
| `src/infra/canton/interactiveSubmission.ts` | v4 `CantonExternalAdapter`：外部 party，每個 actAs party 以自己的金鑰簽 prepared transaction |
| `src/chains/sim/cantonSim.ts` | 模擬器，行為與上述合約一致 |
| `test/cantonLive.test.ts` | 對真實 participant 的端對端測試（未設定 LocalNet 時略過） |

---

## 2. 角色與信任模型

原本單一的 `issuer` 可以自行鑄造、銷毀和移動所有代幣。現在權力分散到不同 party；正式環境應由不同節點或 HSM 金鑰、不同單位持有。

```mermaid
flowchart LR
  subgraph Bank["本行"]
    ADM["admin（DemoBank）<br/>作業／registry API"]
    RISK["riskControl<br/>風控覆核、共同簽署"]
    CMP["compliance<br/>KYC／AML、凍結"]
    PAU["pauser<br/>事件應變，只能暫停"]
  end
  SUP["supervisors（FSC）<br/>所有合約的 observer"]
  W["託管錢包<br/>HQ、BR-*"]
  REL["Ledger API 使用者 twdtd-relayer<br/>actAs admin＋錢包"]
  RU["Ledger API 使用者 twdtd-risk<br/>actAs riskControl"]
  REL -. 代表 .-> ADM
  REL -. 代表 .-> W
  RU -. 代表 .-> RISK
  ADM -- 共同簽署每筆持有 --- RISK
  SUP -. 觀察 .- ADM
```

| Party | 可單獨執行 | 不能單獨執行 |
|---|---|---|
| `admin` | 提出鑄造、earmark 與完成持有人提出的贖回、清理過期合約、關閉帳戶 | 產生代幣、改上限、恢復暫停、移動他人持有 |
| `riskControl` | 核准或拒絕鑄造 | 提出鑄造、動用持有 |
| `compliance` | 開戶提案、凍結／停用、更新 KYC、法律扣押 | 產生價值、移動資金 |
| `pauser` | **暫停** | 恢復（需 admin＋riskControl） |
| 持有人（錢包） | 轉帳、圈存、撤回自己的待收指令、申請贖回 | 銷毀、鑄造、繞過 KYC 或凍結、動用被鎖定的資金 |
| `supervisors` | 查看所有持有、帳戶、收據與發行證明 | 任何動作 |

每張 `DepositHolding` 由 **admin、riskControl、owner** 三方簽署：

- 銀行任何一把鑰匙都無法單獨產生或銷毀價值；
- 持有人無法單獨銷毀；
- 未經持有人同意，任何人都無法扣款。

**relayer 使用者不具 riskControl 權限**，所以即使 relayer（或其憑證）被入侵，也無法鑄造。

---

## 3. 合約地圖

```mermaid
classDiagram
  direction LR
  class TokenRegistry {
    <<TransferFactory · AllocationFactory · SettlementFactory>>
    TokenRegistry_Redeem
  }
  class InstrumentState { paused · limits }
  class SupplyControl { supplyCap · allocatedLimit }
  class SupplyShard { limit · issued }
  class AccountAgreement { KYC · status · autoAccept }
  class DepositHolding { <<HoldingV2>> amount · lock }
  class MintRequest
  class DepositTransferInstruction { <<TransferInstructionV2>> }
  class DepositAllocation { <<AllocationV2>> }
  class SettlementReceipt { instructionId · retainUntil }

  TokenRegistry ..> InstrumentState : fetch
  TokenRegistry ..> AccountAgreement : fetch
  TokenRegistry --> DepositHolding : consume／create
  TokenRegistry --> SettlementReceipt : 轉帳／贖回
  SupplyControl "1" --> "n" SupplyShard
  MintRequest --> SupplyShard : Issue
  MintRequest --> AccountAgreement : Credit
  MintRequest --> SettlementReceipt
  AccountAgreement --> DepositHolding : Credit（唯一的建立路徑）
```

---

## 4. 主控台作業如何落到 Canton

| 主控台作業 | CSI intent | Canton | 使用者（actAs） |
|---|---|---|---|
| 鑄造 | `MINT_ONLY` | 建立 `MintRequest` → `MintRequest_Approve` | `twdtd-relayer`（admin）→ `twdtd-risk`（riskControl） |
| 總行→分行調撥、錢包間轉帳 | `BURN_AND_MINT` | `TransferFactory_Transfer`（代幣標準），registry 合約以 explicit disclosure 附上 | `twdtd-relayer`（轉出錢包） |
| 贖回 | `BURN_ONLY` | `TokenRegistry_Redeem`：銷毀、退還分片額度、建立收據，同一筆交易 | `twdtd-relayer`（持有人＋admin） |

### 4.1 鑄造（鏈上四眼）

```mermaid
sequenceDiagram
  autonumber
  participant C as 主控台（經辦 → 覆核）
  participant R as relayer（twdtd-relayer）
  participant K as 風控（twdtd-risk）
  participant L as Canton
  C->>R: 已簽章 CSI（MINT_ONLY）
  R->>R: verifyCsi（簽章者、意圖角色、到期、欄位）
  R->>L: create MintRequest（actAs admin，commandId = id:request）
  K->>L: MintRequest_Approve（actAs riskControl，commandId = id:approve）
  L->>L: 未暫停 → SupplyShard_Issue（≤ 分片上限）→ AccountAgreement_Credit（KYC 有效）
  L-->>C: DepositHolding＋SettlementReceipt(RK_Mint)
```

正式環境中，風控使用者可設在另一個 participant（`CANTON_RISK_LEDGER_URL`），使用自己的憑證（`CANTON_RISK_TOKEN`）。

### 4.2 轉帳（代幣標準＋explicit disclosure）

```mermaid
sequenceDiagram
  autonumber
  participant R as relayer
  participant API as registry 讀取（以 admin 身分）
  participant L as Canton
  R->>API: factory、InstrumentState、雙方 AccountAgreement、轉出方持有
  API-->>R: choice context＋disclosedContracts
  R->>L: TransferFactory_Transfer（actAs 轉出錢包，無 readAs）
  L->>L: 未暫停、雙方 KYC 有效 → 消耗輸入、找零 → 收款方 autoAccept 直接入帳
  L-->>R: Completed＋SettlementReceipt(RK_Transfer)
```

本行託管錢包開戶時設為 `autoAccept`，所以轉帳一步完成。若收款方未設定 `autoAccept`，會先建立待收指令，relayer 再以收款方身分 accept；accept 時必須揭露轉出方被鎖定的持有。

### 4.3 贖回

`TokenRegistry_Redeem` 需要持有人和銀行在同一筆交易中共同簽署。外部錢包則走代幣標準的兩階段贖回：轉入 burn 帳戶 → `Earmark`（銀行開始撥款，持有人不能撤回）→ 帶核心帳務參考號完成；撥款失敗則退回。

### 4.4 外部 party（D-3，互動式提交）

`CantonExternalAdapter` 使用同一套指令組裝：

- **鑄造**：`CreateAndExercise(MintRequest, MintRequest_Approve)`，同一筆 prepared transaction 由發行行和風控兩把金鑰各簽一次；
- **轉帳**：在 prepare 時附上 `disclosedContracts`；
- **贖回**：由持有人和發行行兩把金鑰簽署。

prepare 必填 `synchronizerId`，取用順序為：設定值 → 揭露合約所在的 synchronizer → 該 party 已連線的 synchronizer。

### 4.5 DvP（跨 registry 原子結算）

`twdtd-dvp` 只依賴代幣標準介面，可以結算 TWD-TD 對任何 CIP-0112 工具，例如集保結算所（TDCC）的公債。流程是：

1. executor 建立 `DvpTrade`；
2. 各方以 `AllocationFactory_Allocate` 圈存；
3. `DvpTrade_Settle` 在同一筆交易中對每個 registry 呼叫 `SettlementFactory_SettleBatch`。

所有腿要嘛全部完成，要嘛全部不動。逾時後可以取消或撤回，資金不會卡住。主控台目前尚未提供 DvP 作業。

---

## 5. 冪等、對帳與收據

- 每一筆鑄造、轉帳、贖回都會產生以 CSI `instructionId` 為鍵的 `SettlementReceipt`。`isExecuted()` 依收據判定是否已執行；重送同一筆已簽章指令時會回報 `alreadyExecuted`，不會重複入帳（已有端對端測試）。
- 轉帳的 instructionId 放在 `transfer.meta`（`twdtd.demobank.tw/instruction-id`）。
- `commandId` 使用 instructionId（鑄造分為 `:request`、`:approve` 兩段），由 participant 的去重機制擋下重複送出。
- 流通量是所有 `SupplyShard.issued` 的總和，與 Besu 加總後須等於核心存款負債（全域不變量）。
- 收據有保留期限（預設 400 天），到期後由 admin 以 `SettlementReceipt_Expire` 歸檔，歷史紀錄留在 update stream／PQS。

## 6. Choice context 鍵

所有鍵都以 `TwdTd.Types.keyPrefix`（`twdtd.demobank.tw/`）開頭；TypeScript 端以 `CANTON_KEY_PREFIX` 設定，兩邊必須一致。

| 鍵 | 合約 | 使用於 |
|---|---|---|
| `instrument-state` | `InstrumentState` | 所有動作（暫停、時限） |
| `sender-account` | 轉出方 `AccountAgreement` | 轉帳、圈存、贖回 |
| `receiver-account` | 收款方 `AccountAgreement` | 轉帳、accept |
| `supply-shard` | `SupplyShard` | 贖回 |
| `account/<party>/<accountId>` | 各授權方 `AccountAgreement` | DvP 結算 |

## 7. 暫停與凍結

| 動作 | 工具暫停 | 帳戶凍結／停用／KYC 過期 |
|---|---|---|
| 鑄造核准 | ✗ | ✗ |
| 轉帳、圈存、accept、DvP 結算、`TokenRegistry_Redeem` | ✗ | ✗ |
| 拒絕、撤回、到期（資金退回原持有人） | ✓ | ✓ |
| 完成已 earmark 的贖回（銀行已撥款） | ✓ | ✓ |

原則：出狀況時，資金只能**退回原持有人**，不能往前移動。

## 8. 原 MVP 問題與修正

| # | 原問題 | 修正 |
|---|---|---|
| P1 | 單一 issuer 金鑰即可鑄造，四眼與上限只在 TypeScript | 鏈上 `MintRequest` 四眼；relayer 與風控為不同使用者；分片上限由帳本強制 |
| P2 | 持有人可單獨銷毀（`Account_Debit`） | 移除；贖回需持有人＋銀行共同簽署，或代幣標準兩階段贖回 |
| P3 | 只檢查收款方 KYC；凍結不在 Daml | 雙方 `AccountAgreement` 皆須有效且 KYC 未到期；凍結、停用、關閉、法律扣押都在鏈上 |
| P4 | `readAs issuer`，只適用單一節點 | explicit disclosure＋choice context；持有人可在其他節點或為外部 party |
| P5 | `SupplyState` 單一熱點 | `SupplyShard` 分片，依 instructionId 決定分片 |
| P6 | 收據與稽核事件永不歸檔，adapter 每次掃描全部 | 收據有保留期限；adapter 快取已確認的 instructionId |
| P7 | Daml 沒有暫停 | `InstrumentState`：一把鑰匙暫停、兩把鑰匙恢復 |
| P8 | 到期只在鏈下檢查 | `assertWithinDeadline`／`assertDeadlineExceeded`（帳本時間，外部簽章也適用） |
| P9 | 不符合 CIP-0056 | 實作代幣標準 V2 介面 |
| P10 | DvP 等場景只在 TypeScript 模擬 | 帳本上的 allocation 與跨 registry 原子結算 |
| P11 | 外部簽章 prepare 未帶 `synchronizerId`，對真實 participant 會失敗 | 已補上（以真實 participant 驗證） |

## 9. 建置、測試、執行

```bash
# Daml：建置全部套件並執行 Daml Script 測試
cd daml && dpm build --all && (cd twdtd-tests && dpm test)

# LocalNet：dpm sandbox，或 CANTON_HOME=<Canton 3.x> 使用私有 synchronizer deposits
canton-localnet/run.sh

# 主控台接實鏈
CANTON_MODE=live CANTON_LEDGER_URL=http://localhost:7575 CANTON_PARTIES_FILE=canton-localnet/parties.json npm run start:dev

# 端對端測試（鑄造四眼 → 調撥 → 轉帳 → 贖回、重放、KYC 拒絕、外部簽章 prepare）
CANTON_LIVE_URL=http://localhost:7575 CANTON_PARTIES_FILE=canton-localnet/parties.json npx vitest run test/cantonLive.test.ts
```

CI（`.github/workflows/ci.yml`）的 `daml` 工作執行建置與 Daml Script 測試；`canton-e2e` 工作啟動 LocalNet 並執行上述端對端測試。

### 環境變數

| 變數 | 預設 | 說明 |
|---|---|---|
| `CANTON_MODE` | `sim` | `live` 時連線 participant |
| `CANTON_LEDGER_URL` | — | JSON Ledger API（relayer） |
| `CANTON_USER_ID`／`CANTON_TOKEN` | `twdtd-relayer`／— | relayer 使用者（actAs admin＋錢包） |
| `CANTON_RISK_USER_ID`／`CANTON_RISK_TOKEN` | `twdtd-risk`／— | 風控使用者（actAs riskControl） |
| `CANTON_RISK_LEDGER_URL` | 同 `CANTON_LEDGER_URL` | 風控所在 participant |
| `CANTON_PARTIES_FILE` | — | `canton-localnet/parties.json`（issuer、riskControl、compliance、pauser、regulator、各錢包） |
| `CANTON_PACKAGE_NAME` | `twdtd-deposit-token` | registry 套件名稱 |
| `CANTON_INSTRUMENT_ID` | `TWD-TD` | 工具代碼（鏈上 2 位小數） |
| `CANTON_KEY_PREFIX` | `twdtd.demobank.tw/` | 須等於 `TwdTd.Types.keyPrefix` |

## 10. 正式上線注意事項與已知限制

- **介面 DAR**：`daml/vendor/` 為了離線建置而內含介面原始碼。正式環境應改用網路所執行之 Splice 版本的正式 DAR，否則套件 ID 與錢包不一致。
- **金鑰分離**：admin、riskControl、compliance、pauser 應由不同節點、HSM 或外部 party 金鑰持有，四眼控管才有實質意義。LocalNet 沒有啟用驗證，使用者權限分離只在啟用 JWT 的節點上生效。
- **鑄造去重**：Daml 3 沒有 contract key，以 instructionId／核心帳務參考號去重由經辦服務（鏈下）負責，鏈上收據作為證明。
- **收據查詢**：目前以 admin 身分查詢有效合約；量大時改用 PQS。
- **未支援**：迭代結算（`nextIterationFunding`）、provider 帳戶；DvP 尚未接到主控台作業。
- **升級**：發布新版前用 `dpm upgrade-check --both 舊.dar 新.dar` 檢查 SCU 相容性；新增欄位請用 `Optional`。
- 尚待第三方 Daml 稽核。
