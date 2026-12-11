# 系統架構

## 分層

```
使用者層   行員（經辦／覆核／稽核／系統管理）
            │ AD/IC 卡 + OTP
應用層     web/（繁中、RWD）── src/server.ts（REST API、安全標頭、CSRF、Session）
            │
控制平面   src/auth/       登入流程、PAM 角色對應、職能分離、JIT
           src/domain/     Maker/Checker 狀態機、預檢、核心系統圈存、全域不變量
           src/audit/      雜湊鏈稽核軌跡、CSV 匯出
            │ CSI v2（CSI + chain 欄位），一把銀行金鑰簽 EIP-712
路由       src/chains/router.ts  Chain Router 依 chain 分流
            │
執行層     BESU   ── sim/besuSim.ts（模擬）／besu/adapter.ts（實鏈：SettlementConsumer.settle）
           CANTON ── sim/cantonSim.ts（模擬）／canton/adapter.ts（實鏈：JSON Ledger API v2 → TWD-TD 代幣標準 V2 registry）
```

新增第三條鏈 = 實作 `ChainAdapter`（`src/chains/types.ts`）與 `ChainProfile`，於 `src/app.ts` 註冊。

## 一筆申請的生命週期

| 狀態 | 意義 | 寫入稽核 |
|---|---|---|
| `PENDING_APPROVAL` | 經辦送出，預檢通過 | `REQUEST_*` |
| `REJECTED`／`CANCELLED` | 覆核退回／經辦撤回 | `REJECT`／`REQUEST_CANCEL` |
| `FUNDED` | 覆核以第二因子核准；鑄造時核心系統圈存；CSI 已簽章 | `APPROVE`、`CSI_SIGNED` |
| `SUBMITTED` | 已送 Chain Router（Besu tx hash／Canton updateId） | `CHAIN_SUBMIT` |
| `SETTLED` | 帳本確認（Besu `executed(id)`／Canton 以 instructionId 為鍵的 `SettlementReceipt`）；鑄造確認圈存、贖回入帳；執行全域不變量 | `SETTLED`、必要時 `INVARIANT_CHECK` |
| `FAILED` | 帳本拒絕或逾時；鑄造時解除圈存（補償） | `SETTLEMENT` |

| 作業 | CSI intent | Besu | Canton choice | 錢包規則 |
|---|---|---|---|---|
| 鑄造 | `MINT_ONLY` | `Token.mint` | 建立 `MintRequest`（relayer 使用者，actAs issuer）→ `MintRequest_Approve`（風控使用者，actAs riskControl） | 只能入總行託管錢包 |
| 總行→分行調撥 | `BURN_AND_MINT` | burn + mint | `TransferFactory_Transfer`（代幣標準 V2，actAs 轉出方；registry 合約以 explicit disclosure 附上） | 總行 → 分行 |
| 錢包間轉帳 | `BURN_AND_MINT` | burn + mint | `TransferFactory_Transfer` | 分行 → 分行／總行 |
| 贖回 | `BURN_ONLY` | `Token.burn` | `TokenRegistry_Redeem`（actAs 持有人＋issuer 共同簽署） | 任一錢包 |

Canton 合約與 adapter 細節見 [CANTON-TOKEN-STANDARD.md](CANTON-TOKEN-STANDARD.md)。

## 已決定事項（簡報第 12 頁）

- 銀行間**私有**同步器（非 Global Synchronizer）。
- 同一張存款代幣在兩鏈**雙重發行**；不做跨鏈 DvP，兩鏈之間不互轉。
- 銀行 party 由**本行節點代管**（node-hosted）；Relayer 的 Ledger API user 具發行行與託管錢包的 actAs，**不具** riskControl；鑄造須由另一個風控 Ledger API user 核准（鏈上四眼）。CSI 簽章由 relayer 在送出前驗證，並保留為稽核證據。

## 全域不變量

`Besu 流通量 + Canton 流通量 = 核心系統代幣化存款負債`，每次結算後與每次讀取總覽時驗證；不符即寫入 `ALERT`、暫停受理新申請。

## 預檢（申請時與核准時各跑一次）

PAM 角色權限、系統未暫停、金額為正整數且不超過單筆上限、錢包路徑符合作業規則、收款錢包在白名單、轉出錢包可用餘額（扣除待覆核中轉出）、該鏈流通上限（含待覆核鑄造）、核心準備帳戶足額。

## 來源

- 控制平面與 Besu 合約衍生自 [aws-samples/sample-tokenized-deposits](https://github.com/aws-samples/sample-tokenized-deposits)（MIT-0）。
- Canton adapter 與 Ledger API client 源自 multichain fork 第 1–2 階段；Daml 合約已改寫為 Canton 代幣標準 V2（CIP-0056／CIP-0112）registry（`daml/twdtd-deposit-token`）。
