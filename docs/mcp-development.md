# EIC CMS MCP 開發設計

狀態：34 個 tools 與 OAuth 已加入 repo；功能開關預設關閉。本次 CMS 上稿擴充尚未部署，雙平台新功能仍需實機驗收。更新：2026-12-09。

本文件保留架構決策與上線驗收要求。查詢、AI、圖文草稿、照片上傳與共用分類標籤維護原有 28 個 tools；2026-12-09 依 einfo-editor 對照新增 6 個 CMS 工具，共 34 個，詳見 [功能對照](mcp-editor-comparison.md)。Google 文件與報表整合暫緩。具體設定與操作範例見 [MCP 設定與操作](../packages/eic/mcp/README.md)。

實作摘要：官方 SDK 鎖定 `1.30.0`、HTTP tests 以 MCP `2025-11-25` 為基準；不宣稱已通過較新協定或平台實機驗收。OAuth store 使用單一 server-only `McpRecord`（以 kind 區分），grant 亦作 refresh family。AI／寫入分別由 `MCP_AI_TOOLS_ENABLED`／`MCP_WRITE_ENABLED` 控制，預設關閉，並需額外取得 `cms:ai`／`cms:write`；線上文章編輯與發布另需 `cms:publish`。連線採 connect-first HTTP 401，提供 tool securitySchemes metadata；未實作匿名 tool-level lazy linking。

自動測試涵蓋 OAuth、權限、交易、上稿與候選資料在送 AI 前的權限過濾；5 個隔離 PostgreSQL 案例需設定測試資料庫後執行。一般程式測試不能替代真實資料 ACL、Google OAuth、ChatGPT／Claude、多 instance 及部署驗收。

## 1. 目標與架構決策

在既有 repo 加入遠端 MCP，讓經授權的 AI client 以 CMS 使用者身分查詢內容、取得 AI 建議、編輯圖文及發布／排程文章。

採用以下設計：

- 同 repo、同 `packages/eic`、初期同 Cloud Run 服務部署，提供 `/mcp`。
- 使用 Streamable HTTP 與官方 TypeScript SDK；具體版本須通過既有建置環境及目標 client 相容性測試後鎖定。
- 共用 Google 登入、CMS `User`、角色與內容服務。
- 增加 MCP 專用 OAuth 授權層；CMS cookie 與 MCP access token 各自驗證。
- 第一版同時支援 ChatGPT 與 Claude 的遠端連線，兩者皆為上線驗收門檻；不是擇一完成。
- MCP resource server 與 OAuth authorization server 在程式上分成模組，即使初期同一服務部署。
- MCP 預設關閉，僅允許在 `ACCESS_CONTROL_STRATEGY=cms` 的服務啟用。
- 權限取「使用者目前權限 ∩ client 獲授權 scopes ∩ tool 操作限制」的交集。

同 repo 不限制日後分開部署。若 MCP 流量或故障隔離需求增加，可保留共用程式碼並分成不同服務；OAuth issuer 與 resource URL 變更須另外規劃 token 與連線遷移。

本次提供白名單欄位的圖文編輯、照片上傳、共用資料維護及發布／排程；不提供任意 GraphQL、SQL、URL 抓取、帳號管理或刪除。持久排程只執行經使用者授權建立的工作，到期重新檢查該使用者 CMS 權限。

## 2. 現況與整合位置

| 現有檔案 | 已確認的行為 | MCP 整合要求 |
| --- | --- | --- |
| `packages/eic/keystone.ts` | Keystone 6；`server.extendExpressApp` 註冊 Express 路由 | 加入 MCP 與授權路由，保留原有路由及 middleware |
| `packages/eic/services/google-oauth.ts` | Google Authorization Code、PKCE、OIDC nonce、email 驗證，登入後建立 CMS session | 重用 Google 身分驗證，不直接把 Google token 發給 MCP client |
| 同上：`withGoogleSessionData` | CMS session 僅接受 cookie；暫時移除 Authorization header；每次重讀 User | 保留行為，MCP 另外驗證 token 並建立 request context |
| 同上：`sanitizeReturnTo` | 僅允許站內路徑，拒絕 `/api/auth`、登入迴圈及外部網址 | MCP 登入完成後回到 `/mcp-auth/continue`，不放寬成任意 redirect |
| 同上：`findOrBootstrapCmsUser` | 以已驗證 email 對應 User；空資料庫允許建立第一位 admin | MCP 授權流程只能使用既有 User，不觸發首次管理員 bootstrap |
| `packages/eic/lists/User.ts` | `admin`、`moderator`、`editor`、`contributor` | 以資料庫目前角色判斷；目前沒有獨立停用欄位，不假設已具備 |
| `packages/eic/lists/Post.ts` | 有 operation、filter、field 權限；部分 filter 會讀取 HTTP body 中的 GraphQL query | 抽出明確內容存取政策，不能把 MCP body 或偽造 GraphQL query 當授權依據 |
| `packages/eic/services/*` | 已有 tags、RSS 標題、圖片及報題相關服務；部分直接呼叫 Prisma/raw SQL | 逐項審查副作用與資料權限後才掛成 tool |
| `packages/core/src/utils/accessControl.ts` | 不同 strategy 的存取規則不同；`gql`、`preview` 會放寬部分檢查 | MCP 不得因共用 image 而在其他 strategy 開放 |
| `cloudbuild.yaml`、`packages/eic/Dockerfile` | Cloud Build 以 package 為 build context，複製本地 core lib，可部署多個 Cloud Run 服務 | 新程式放在 package 內；逐服務設定開關，不能僅靠 image 區隔 |
| `packages/eic/run.sh` | 啟動時執行 migration，CMS 模式另有 HTTP/2 proxy | 驗證 proxy 對 MCP headers、串流與 timeout 的處理 |

目前宣告使用 Node 24.22.1、TypeScript 4.7.x、Express 4、Keystone core 5.2.0。SDK 相容性不能只以 Node 版本判定；須確認 ESM/CJS、型別語法、Express adapter 與 Keystone build。若需升級 TypeScript，應在獨立步驟驗證整個 CMS。

## 3. 登入與授權模型

Google 是使用者的身分提供者；EIC 的 MCP 授權層負責決定哪個 client 可以代表哪個 CMS User 執行哪些操作。Google OAuth client ID 與 MCP client ID 是不同的識別碼。

Google `openid email profile` scopes 與本系統的 `cms:read` 等 scopes 不混用。Google 登入成功不等於同意某個 MCP client 讀取 CMS。

### 3.1 連線流程

1. Client 呼叫 `/mcp`；缺少有效 token 時回傳 HTTP 401 及 `WWW-Authenticate`，指向 protected resource metadata。
2. Client 讀取資源與授權伺服器 metadata，取得已登錄的 client ID，發起 Authorization Code + PKCE S256。
3. 授權層先驗證 client、redirect URI、resource、scope、PKCE 參數，將請求存成短效的授權 transaction。
4. 顯示 client 名稱、回呼位置及要求權限；使用者確認後進行既有 Google 登入，已有有效 CMS session 則重用登入狀態。不得把 Google 既有同意當成 MCP 同意。
5. Google callback 保持在 `/api/auth/google/callback`；MCP 發起的登入必須以受保護的 transaction 標記辨識，採用「只查既有 User」流程。不能只靠 query string 決定是否略過 bootstrap。
6. 登入完成後回到 `/mcp-auth/continue`，重新驗證 transaction、登入者及 CSRF，再由該登入者確認最終授權；client 或 scopes 變更須重新同意。
7. 授權層產生單次、短效 authorization code，導回已驗證的 client redirect URI，帶回原 `state` 及本系統 `iss`。
8. Client 用 code、code verifier、原 redirect URI、resource 與相應 client authentication 呼叫 token endpoint。
9. 授權層原子性消耗 code，建立 grant 與 MCP token；client 以 `Authorization: Bearer ...` 呼叫 `/mcp`。
10. 每次 MCP 請求重新確認 token、grant、client、User 與最新角色，再執行 tool。

Google 與 MCP 是兩段不同的 OAuth 流程，state、PKCE verifier、code 不能互換。Google callback 僅回到站內 continuation；外部 client redirect 只由 MCP 授權層執行。

### 3.2 ChatGPT／Claude 相容性與 Client 登錄

兩者都走 OAuth Authorization Code + PKCE，差異在 client 登錄、callback、token endpoint client authentication 與登入觸發訊號，不需要兩套 Google 登入或兩套使用者資料。以下以 ChatGPT 遠端 MCP 與 Claude hosted custom connector（網頁／Desktop）為第一版目標；Claude Code 的原生 loopback 流程與兩家直接 API 傳入 token 的模式不算本次驗收替代品。

2026-11-23 官方文件查核摘要：

| 相容點 | ChatGPT | Claude hosted connector | 本專案決策 |
| --- | --- | --- | --- |
| Client 登錄 | CIMD、DCR、provided client | CIMD、DCR、自行提供 client | 三種路徑均納入第一版，CIMD 為預設連線設定 |
| CIMD token 驗證 | 支援 `none`、`private_key_jwt` | 一般 CIMD 選擇條件包含支援 `none`；部分情境可用 signed assertion | 第一版共同基準為 `none` + PKCE，不強制 `private_key_jwt` |
| Redirect URI | 依 issuer 支援與連線設定，可能使用固定或 callback-ID 專屬 URI | Hosted callback 為 `https://claude.ai/api/mcp/auth_callback` | 各 client 分別精確綁定；ChatGPT 由管理頁取實值 |
| 登入觸發 | 支援 HTTP challenge；tool-level linking 另有 `securitySchemes` 與 `_meta["mcp/www_authenticate"]` | 保護請求須回 HTTP 401 + `WWW-Authenticate`，不能只回 HTTP 200 tool error | HTTP challenge 為共同基準；另提供 OpenAI tool metadata adapter |

上述平台行為依 [4]–[7]；CIMD／DCR 是 client 身分登錄方式，`none`／secret／signed assertion 才是 token endpoint 的 client authentication，不能混為一談。

#### 第一版必須實作的登錄方式

1. **CIMD**：authorization server metadata 宣告 `client_id_metadata_document_supported=true`，且支援 `none`。只接受管理者核准的 metadata URL／嚴格路徑規則；驗證 document 的 client ID、redirect URIs 與可用 auth methods。公開 metadata 不證明呼叫端持有秘密，仍需 PKCE、使用者登入及逐 client 同意。
2. **DCR 相容層**：提供 `/mcp-auth/register`，以 JSON 接收登錄，支援 public client 的 `none` + PKCE。登錄可在使用者登入前進行，但限制 redirect URI、grant type、scopes、大小與頻率；註冊成功只建立 client，不授予 CMS 存取權。`client_name=ChatGPT` 或 `Claude` 不構成可信身分。
3. **預先登錄 client**：為兩個平台及 dev/prod 分別建立 client。支援 public client，以及需要 secret 的 confidential client；後者提供 `client_secret_basic`、`client_secret_post` 的實作能力，但每筆 client 固定其登錄的驗證方法。不得因漏傳 secret 自動降級成 public client。[7]

本次規範查核為 MCP 2026-07-28；DCR 雖已朝相容用途發展，本專案仍把它列為支援路徑，不等待 CIMD 在所有連線入口都可用。[1] `private_key_jwt` 不屬第一版共同連線的必要條件，未實作前不宣告支援；未來加入時需完整驗證 JWKS、簽章、audience、期限及 assertion 重放。

#### Callback、metadata 與 client 生命週期

- ChatGPT 的固定 callback 候選為 `https://chatgpt.com/connector_platform_oauth_redirect`，另有 `https://chatgpt.com/connector/oauth/{callback_id}`；`{callback_id}` 是說明用佔位符，不得原樣加入設定或變成寬鬆 wildcard。以該連線管理頁及已驗證 CIMD 為準。[4]
- Claude hosted client 僅登錄上表的官方 callback；不要為了「可能相容」自行加入未確認網域、路徑或 localhost。2026-12-23 補上 Codex／Claude Code 的 native-client policy：僅接受明確核准 CIMD、`application_type: native`、文件列出的 loopback callback，只有埠可變動。實際 client IDs 與部署設定見 `packages/eic/mcp/README.md`，不擴充 DCR 的 HTTP callback。
- 原有 Google callback 維持 `/api/auth/google/callback`；以上 ChatGPT／Claude callbacks 登錄在我們的 MCP 授權層，不登錄成 Google OAuth 的 callback。
- `authorization_servers` 第一版只提供同一個正確 issuer；resource 固定為使用者設定的完整 `/mcp` URL，不容許任意 path、尾斜線或環境別名造成不一致。
- CIMD 若含新版 auth-methods 陣列與舊版單值，依鎖定版本的規範、server 支援集合及本地 client policy 判斷；不只讀單值就誤拒 public-client 路徑。CIMD 檢查失敗不得默默跳過驗證，改走 DCR 須由 client 明確重新發起。
- CIMD 抓取以 HTTPS、DNS/IP 檢查、禁止私網與 metadata service、redirect 重驗、逾時、大小上限及快取保護，避免 client_id 成為 SSRF 入口。metadata 的 client_name 僅供顯示，授權頁同時顯示已驗證來源。
- 已登錄的 client ID／secret 不隨 access token 到期而刪除。DCR 清理僅處理無有效 grant 且符合保留政策的紀錄，避免仍在使用的連線突然變成 `invalid_client`。

#### 登入觸發與重新授權

第一版以「連線時登入、所有內容 tools 需要 OAuth」為共同設定；不要為不同 User-Agent 改變權限規則。

- HTTP 層先驗證 token 與 tool 所需 scopes，缺 token 或失效回 401；缺 scope 回 403 + `insufficient_scope` challenge。Challenge 包含 resource metadata URL、所需最小 scope，錯誤時附 error 與可公開的 error_description。
- 每個 tool 宣告對應 OAuth scopes；OpenAI adapter 依鎖定 SDK 的格式提供 `securitySchemes` 及必要的 `_meta` 相容欄位。由同一份 tool policy 產生 scopes 與 challenge，避免 metadata 和後端規則不一致。
- ChatGPT 的 tool-level linking 錯誤 `_meta["mcp/www_authenticate"]` 屬額外的介面相容能力，不能取代 Claude 所需的 HTTP challenge。[4][6] 若採用該模式，僅產生登入提示，不執行內容 handler；須獨立測試並記錄其協定／SDK profile，不把 HTTP 200 tool error 當所有 clients 的通用授權失敗。
- 若實測 client 的掃描流程需要登入前列出 tools，僅開放靜態的 protocol discovery／tool schemas；不查詢使用者資料，不執行任何內容 tool。這是明確的 method allowlist，不是關閉 `/mcp` 授權。
- 重新授權只能補足允許的 scope，不能修復使用者本身不足的角色權限；後者直接拒絕，避免無限登入迴圈。

兩邊均需完成首次登入、token 到期、refresh、撤銷後重新連線的實機驗收。第一版不以能在 MCP Inspector 成功連線就宣稱雙平台相容。

### 3.3 Token 與授權紀錄

第一版採高熵隨機 opaque tokens，資料庫只存 token hash；避免把目前角色固化在長效 token 中。授權層負責發行，resource server 經內部 verifier 查驗。以下期限是本專案建議預設值，可透過設定調整：

| 項目 | 預設期限 | 規則 |
| --- | --- | --- |
| 授權 transaction | 10 分鐘 | 綁定瀏覽器、client、redirect URI、resource、scope、PKCE 與同意狀態 |
| Authorization code | 60 秒 | 至少 256-bit 隨機值、只存 hash；跨 instance 只能兌換一次 |
| Access token | 15 分鐘 | 綁定 user、client、resource、scope、grant；只從 Authorization header 接受 |
| Refresh token | 最長 30 天 | 僅明確授予離線存取時發行；每次輪替，保留已消耗記錄偵測重用 |
| Grant | 最長 30 天 | 可主動撤銷；到期重新登入並授權，不因 refresh 無限延長 |

Refresh 必須在同一 DB transaction 內消耗舊 token 並建立新 token；重用已消耗 token 時撤銷整個 token family。Client 在網路失敗後重試而觸發重用時，須重新授權，不復活舊 token。

不得接受 CMS session cookie、Google access token 或 ID token 作為 `/mcp` 的 Bearer credential。MCP token 也不得取得 `/api/graphql` 或 Admin UI 的登入能力。不同環境使用不同 issuer、resource 與 token store，dev token 不可用於 prod。[1][2]

CMS 登出與撤銷 MCP grant 是不同動作；管理介面需提供「撤銷此連線」與「撤銷自己的所有 MCP 連線」。第一版每次讀取目前 User 與 grant，角色調降、刪除帳號或撤銷 grant 在後續請求立即生效；已執行中的請求不承諾可追回。

## 4. HTTP 介面

假設 canonical origin 為 `https://cms.example.org`，resource 為 `https://cms.example.org/mcp`，issuer 為 `https://cms.example.org`。實際值由受信任設定提供，不從任意 Host 或 X-Forwarded-Host 推導。

| 路由 | 用途 | 驗證 |
| --- | --- | --- |
| `/mcp` | Streamable HTTP MCP endpoint；方法依鎖定的 SDK／協定版本處理 | MCP Bearer token |
| `/.well-known/oauth-protected-resource/mcp` | resource、authorization_servers、基本 scopes | 公開 metadata |
| `/.well-known/oauth-protected-resource` | 同一 MCP 資源的 discovery fallback，內容與 path-aware 文件一致 | 公開 metadata |
| `/.well-known/oauth-authorization-server` | issuer、authorize/token/revoke endpoints、PKCE、client auth 能力 | 公開 metadata |
| `POST /mcp-auth/register` | DCR 相容登錄；使用 JSON parser | 登錄政策、redirect URI/scopes allowlist 與限流；不要求 CMS cookie |
| `GET /mcp-auth/authorize` | 驗證 OAuth 請求並顯示 client 與權限 | 已登錄 client；可尚未登入 |
| `POST /mcp-auth/login` | 確認 client 後銜接 Google 登入 | transaction、瀏覽器綁定、CSRF |
| `GET /mcp-auth/continue` | Google 登入後顯示最終同意頁 | CMS cookie、transaction |
| `POST /mcp-auth/consent` | 同意或拒絕，發行 code 或回傳授權錯誤 | CMS cookie、transaction、CSRF |
| `POST /mcp-auth/token` | code exchange、refresh | PKCE／refresh token 與 client authentication |
| `POST /mcp-auth/revoke` | 標準 token 撤銷 | 綁定的 client 與 token；不洩漏 token 是否存在 |
| `/mcp-connections` | 使用者查看及撤銷自己的 grants | CMS cookie；變更採 POST 與 CSRF |

Metadata 必須與實際功能一致：`response_types_supported` 為 `code`；PKCE 僅接受 `S256`；advertise 的 grant types、scopes、token endpoint auth methods 都需實作。第一版在成功及可安全導回 client 的錯誤授權 response 都發出 `iss`，並宣告 `authorization_response_iss_parameter_supported=true`。`offline_access` 只在 authorization server metadata 與需要 refresh 的授權流程中宣告，不放進 resource 的基本 scope challenge。[1]

第一版 OAuth metadata 至少包含以下能力；此為唯讀設定範例；啟用 AI／寫入時另 advertise 對應 scopes：

```json
{
  "issuer": "https://cms.example.org",
  "authorization_endpoint": "https://cms.example.org/mcp-auth/authorize",
  "token_endpoint": "https://cms.example.org/mcp-auth/token",
  "registration_endpoint": "https://cms.example.org/mcp-auth/register",
  "revocation_endpoint": "https://cms.example.org/mcp-auth/revoke",
  "response_types_supported": ["code"],
  "grant_types_supported": ["authorization_code", "refresh_token"],
  "code_challenge_methods_supported": ["S256"],
  "token_endpoint_auth_methods_supported": ["none", "client_secret_basic", "client_secret_post"],
  "client_id_metadata_document_supported": true,
  "authorization_response_iss_parameter_supported": true,
  "scopes_supported": ["cms:read", "offline_access"]
}
```

以上表示 server 整體能力，不表示每一個 client 都可切換這三種 token auth methods；每個 client 仍受第 3.2 節的個別政策限制。

錯誤規則：

- 缺少、無效、過期或已撤銷 token：HTTP 401 與 Bearer challenge，不 redirect 到 CMS signin。
- 有效 token 缺 scope：HTTP 403、`insufficient_scope`；有 scope 但無資料／角色權限則回傳適當的拒絕結果。
- OAuth 參數錯誤：使用標準 OAuth 錯誤；redirect URI 未通過驗證時就地顯示錯誤，不導向該 URI。
- 查不到與無權讀取的內容使用相同對外結果，避免存在性洩漏。
- Tool 參數及業務錯誤依 SDK 的 MCP error/result 格式回傳；不把授權失敗一律包成 HTTP 200。
- 上游 AI 失敗、功能未啟用、查無結果分開表示；不回傳 SQL、stack trace 或憑證。

## 5. 權限與資料存取

### 5.1 Request context

新增 MCP 專用 context factory：驗證 token → 載入 grant/client → 載入既有 User → 建立只供當次請求使用的 Keystone session context。使用 Keystone 支援的 context API，具體呼叫形式以目前版本驗證；禁止修改共用 context 或全域 session。

身分與 OAuth store 可由封裝好的內部 repository 以必要權限讀寫，對外內容 tools 不得使用 `context.sudo()`。內容查詢優先使用會執行 Keystone access control 的 API，回傳欄位另採 allowlist。不能假設直接呼叫 `context.prisma` 就會執行 list/field ACL。

### 5.2 Post 存取差異

現有 Post filter 在 CMS 模式中，admin/moderator 可查全部；editor 的一般列表限制自己建立的文章，但特定 GraphQL 單筆或 mutation 請求有較寬規則；contributor 限自己建立的文章。

MCP 第一版明確採以下政策，作為現有 ACL 之上的額外限制：

| 角色 | MCP 文章列表與單筆讀取 |
| --- | --- |
| admin / moderator | 現有 CMS ACL 允許的全部文章 |
| editor / contributor | 僅自己建立且現有 ACL 允許的文章 |

不要透過模擬 `req.body.query = 'mutation ...'` 或 GraphQL 單筆查詢繞過限制。後續若要讓 editor 讀取所有已發布文章，應另訂明確 policy 與測試，不以 UI 頁面判斷來擴權。

### 5.3 搜尋與共用服務

向量查詢可在必要處使用參數化 SQL 找候選 ID，但不可直接把 SQL 結果當成可見資料。必須限制候選查詢範圍，並以使用者 context 重新取回允許的欄位；回傳順序與分頁以授權後的結果為準，不暴露未授權標題、分數、筆數或摘要。

以 `postId` 呼叫相似度服務時，必須先確認使用者可讀該 Post，才能讀取標題或 embedding。現有 `post-title-similarity.ts` 的直接 Prisma 讀取與 `tag-similarity-check.ts` 的候選回傳均須審查，不直接掛上 MCP。

## 6. Tools 範圍與契約

以下 28 個 tools 均已實作。AI／寫入仍受獨立開關、scopes 與角色控制，須完成驗收才可啟用。

| 階段 | Tool | 主要輸入 | Scope | 對外回傳 |
| --- | --- | --- | --- | --- |
| 已實作查詢 | `get_current_user` | 無 | `cms:read` | 自己的 ID、姓名、目前角色與有效 scopes；不列出其他使用者 |
| 已實作查詢 | `search_posts` | 關鍵字、狀態、日期範圍、分頁 | `cms:read` | 可讀文章的 ID、標題、狀態、日期與簡短摘要 |
| 已實作查詢 | `get_post` | `postId`、可選內容分頁 | `cms:read` | version、allowlist 中的文章內容及必要關聯，不任意展開 User 或內部 JSON |
| 已實作查詢 | `search_tags` | 名稱關鍵字、分頁 | `cms:read` | 可讀 Tag 的 ID、名稱 |
| 已實作 AI | `check_tag_similarity` | 名稱 | `cms:read`、`cms:ai` | 啟用狀態、可讀候選及距離；沿用服務允許角色 |
| 已實作 AI | `find_similar_rss_articles` | 可讀的 `postId` | `cms:read`、`cms:ai` | 可讀 RSS 候選及來源；既有功能開關仍生效 |
| 已實作 AI | `suggest_post_idea` | 發想文字 | `cms:read`、`cms:ai` | 提案及可讀的參考文章；先確認服務是否有寫入副作用 |
| 已實作草稿 | `create_post_draft` | 明確允許的草稿欄位 | `cms:write` | 新草稿 ID、版本；不得附帶發布 |
| 已實作草稿 | `update_post_draft` | ID、預期版本、欄位變更、idempotency key | `cms:write` | 更新後版本；衝突時拒絕覆寫 |

| 已實作上稿查詢 | `search_editorial_items`、`get_editorial_item` | 固定 kind、名稱／ID、分頁 | `cms:read` | 照片／標籤／三層分類／作者／地點／專題及 version |
| 已實作圖庫 | `upload_photo`、`update_photo` | base64 檔案／metadata、關聯、version、idempotency key | `cms:read`、`cms:write` | 圖片 ID、檔案資訊、圖說與 version |
| 已實作共用資料 | `create_tag`、`update_tag`、`create_section`、`update_section`、`create_category`、`update_category`、`create_classify`、`update_classify`、`create_author`、`update_author`、`create_location`、`update_location` | 白名單欄位、關聯 ID；更新需 version | `cms:read`、`cms:write` | ID、欄位與 version |

| 已實作發布 | `update_post`、`publish_post`、`schedule_post` | 文章 ID、版本、idempotency key；更新欄位／含時區未來時間 | `cms:read`、`cms:write`、`cms:publish` | 狀態、發布時間、版本；原子保存排程 |

圖文草稿接受首圖、OG 圖、標籤、三層分類、專題、地點及署名關聯。contentBlocks 以段落／標題／引言／清單／Photo ID 圖片組成，轉換為既有編輯器原生 DraftJS；禁止任意 JSON／HTML。共用資料工具限 admin/moderator/editor，作者寫入限 admin/moderator；contributor 不繞過既有圖庫或分類 ACL。工具總數為 25，editor 最多 26；依 scopes、角色及開關過濾。詳細契約、檔案限制、儲存副作用及操作範例見操作文件。

輸入不得包含任意 SQL、GraphQL selection、任意 list 名稱或 Prisma filter。所有 ID 與 enum 經 schema 驗證；建議 `pageSize` 預設 20、最大 50，關鍵字最長 500 字。文章與標籤工具使用綁定查詢條件的 opaque cursor；上稿資料工具使用明確的 afterId keyset，每頁重新執行 ACL 與固定篩選，不接受查詢片段。

一般回應以 128 KiB 為建議上限；長文章以段落／字元範圍分頁，明確提供 `truncated`、`nextCursor` 或可繼續讀取的範圍，不靜默截掉內容。搜尋採既有可支援的文字條件，語意搜尋作獨立後續功能，不把兩種搜尋語意混在一起。

唯讀 tools 設定合適的 MCP annotations，但 annotations 不是授權控制。Tools/list 依 scopes 與功能開關提供可用工具；直接呼叫未列出的 tool 仍需重新檢查權限。Tool description 明確說明內容可見性、分頁、是否呼叫外部 AI 與是否產生費用。

寫入階段須另外完成欄位 allowlist、原子版本檢查與 idempotency 儲存；不得由 client 設定 `createdBy` 或角色；state／publishTime 只由專用 publish_post／schedule_post 操作設定，不能夾帶於內容 changes。若產品要求逐次人工確認，需在伺服器端以綁定 user、tool、參數摘要且短效單次的確認紀錄落實；不能只相信模型傳入 `confirmed=true`。

## 7. 持久化與程式模組

Cloud Run 可多 instance 且會重啟，authorization code、grant、token 與撤銷資料使用共用 PostgreSQL；不採 process memory 或本機檔案當正式儲存。

| 提案資料表 | 最低欄位與約束 |
| --- | --- |
| `McpOAuthClient` | 唯一 clientId、登錄來源（CIMD/DCR/provided）、metadata URL 與快取版本、名稱、redirect URIs、client 類型、允許 auth methods、允許 scopes、secret hash（如需要）、停用時間 |
| `McpAuthTransaction` | 隨機 ID、browser binding hash、clientId、redirect URI、resource、scopes、PKCE challenge、client state、綁定 userId、期限、同意／消耗狀態 |
| `McpAuthorizationCode` | 唯一 codeHash、transactionId、userId、clientId、resource、scopes、challenge、期限、usedAt |
| `McpGrant` | userId、clientId、resource、scopes、同意時間、期限、revokedAt |
| `McpAccessToken` | 唯一 tokenHash、grantId、resource、scopes、期限、revokedAt |
| `McpRefreshToken` | 唯一 tokenHash、grantId、familyId、parentId、期限、consumedAt、revokedAt |

授權表以既有 Keystone/Prisma migration 流程管理。若使用 Keystone lists 產生 schema，須在一般 GraphQL 中 omit，所有一般 operation access 預設拒絕，Admin UI 隱藏；只透過內部 OAuth repository 存取。隱藏 UI 不等於資料保護。

Code 兌換及 refresh 輪替使用條件更新與 transaction 保證單次性；已新增期限索引與 `mcp:cleanup` 清理命令。已消耗 refresh token 的偵測資料至少保留至 family 到期，避免清理後失去重用偵測能力。Audit log 僅保留 user/client/tool、grant reference、結果、耗時與 request ID，不記錄 token、code、cookie、完整查詢文字或文章內容。

實際資料表：`McpRecord` 保存 client、transaction、code、grant、access、refresh、rate、lease、write_result、post_schedule；上表是邏輯模型，沒有建立六張獨立表。寫入 idempotency 以 advisory transaction lock 及唯一 key 保證，更新另鎖 Post row 並檢查 get_post 的 version。內容與去重結果同一交易提交，保留 Keystone 欄位權限與 hooks。

| 實際檔案 | 責任 |
| --- | --- |
| `packages/eic/mcp/index.ts` | 路由、OAuth handlers、consent、連線管理、token/context、transport |
| `mcp/config.ts`、`crypto.ts`、`provider.ts` | 設定、scopes、hash／MAC、OAuth grants／token |
| `mcp/clients.ts`、`store.ts` | CIMD/DCR/provided policies、PostgreSQL 儲存及共享限流／lease |
| `mcp/tools.ts`、`advanced-tools.ts` | 28 個 tool contracts、可見範圍、內容查詢與 AI adapter |
| `mcp/drafts.ts`、`mcp/content.ts` | 圖文編輯、發布／排程狀態轉換、Photo entity、版本與交易 |
| `mcp/schedule-store.ts`、`mcp/scheduled-posts.ts`、`scripts/publish-scheduled-posts.js` | 持久 MCP 排程、角色重檢、到期發布、dry run／批次 job 入口 |
| `mcp/editorial.ts` | 照片上傳、圖庫／標籤／分類／作者／地點查詢與維護，既有 list ACL 與 hooks |
| `services/post-idea-suggestion.ts` | MCP 專用候選 owner filter 及進入 AI 前的 ACL adapter；既有 CMS 入口維持原行為 |
| `mcp/*.test.js` | OAuth、HTTP、tools、服務與交易隔離測試 |
| `lists/McpRecord.ts`、`migrations/20261123090000_add_mcp_oauth_store` | 隱藏 OAuth store schema 與遷移 |
| `scripts/cleanup-mcp-records.js` | 過期資料 dry run／批次清理 |

OAuth authorization server 不應由零手刻完整協定。實作階段選定有維護的 OAuth server library/provider adapter，完成相容性驗證；官方 MCP SDK 負責 transport 與 resource-server 整合，不假設它自動提供完整的 Google federation、consent、token store 或 refresh rotation。[3]

## 8. 設定與部署

以下設定已實作，既有 Google OAuth 與 `SESSION_SECRET` 名稱不變；完整範例見維運文件：

| 環境變數 | 預設／用途 |
| --- | --- |
| `MCP_ENABLED` | `false`；主開關 |
| `MCP_PUBLIC_URL` | 完整 canonical `/mcp` URL；啟用時必填 |
| `MCP_OAUTH_ISSUER` | 固定 HTTPS issuer；啟用時必填 |
| `MCP_OAUTH_TRANSACTION_SECRET` | 專用 browser/transaction 保護密鑰，不共用 CMS session secret |
| `MCP_ACCESS_TOKEN_TTL_SECONDS` | `900` |
| `MCP_REFRESH_TOKEN_TTL_SECONDS` | `2592000`，亦不得超過 grant 到期時間 |
| `MCP_WRITE_ENABLED` | `false`；開啟寫入 tools 及 cms:write／cms:publish scopes（舊 grant 不自動取得發布權） |
| `MCP_AI_TOOLS_ENABLED` | `false`；同時受既有 feature toggles 約束 |
| `MCP_OAUTH_CLIENTS_JSON` | 預先配置 public／basic／post clients；confidential secret 存 hash |
| `MCP_ALLOWED_ORIGINS` | 需要瀏覽器呼叫時的明確 allowlist，不能使用任意 credentialed CORS |
| `MCP_CIMD_ALLOWED_CLIENTS` | 管理者核准的 metadata URLs／嚴格路徑規則；非任意外部 URL |
| `MCP_DCR_ENABLED` | `false`；雙平台相容上線配置設為 `true`，完成政策及限流後才開放 |
| `MCP_DCR_ALLOWED_REDIRECT_URIS` | 兩平台核准的完整 callback URIs；不使用任意子網域／路徑 wildcard |

啟用但缺少設定，或 strategy 不是 `cms`，應在啟動時明確失敗。停用時不掛載 MCP、OAuth 或 discovery 路由，其他 CMS 路由維持運作。

掛載順序需讓 MCP body limit 先於既有全域 50 MB JSON parser 生效；`/mcp` 一般方法為 256 KiB；驗證 bearer 及寫入角色後，僅 `upload_photo` 允許 7 MiB JSON envelope、單檔 5 MiB。token/consent 為 16 KiB。OAuth token endpoint 使用符合 OAuth 的 form-urlencoded parser。不要讓同一 body 被多個 parser 消耗。

DCR 使用 JSON，code exchange 與 refresh 使用 form-urlencoded；兩類 endpoint 分別測試，secret-bearing body 不可進入 request log。訂定 discovery／register／code exchange 正常負載下 p95 < 2 秒、refresh p95 < 3 秒的專案目標，另測 Cloud Run cold start；Claude 文件列出的等待上限為前者 10 秒、refresh 30 秒，不能以 server 最終成功取代 client 已逾時的事實。[5]

請求有 Origin 時依 allowlist 驗證；無 Origin 的原生 client 仍須通過 token 驗證。HTTPS、固定 host allowlist、受信任 proxy 設定與精確 redirect URI 比對一併完成。Metadata、授權與 token endpoint 不得被通用登入 redirect 或 CDN cache 覆蓋。

部署順序：

1. 先完成可向後相容的新增表 migration，明確確認 migration 失敗會阻止服務進入 ready；`run.sh` 已以 `yarn run db-migrate || exit 1` 阻止 migration 失敗後繼續啟動。
2. 部署程式但保持 `MCP_ENABLED=false`，驗證 CMS 登入及既有 API。
3. 在 dev 的 CMS 服務啟用 MCP；gql/preview/restricted 服務維持關閉。
4. 分別在 ChatGPT 與 Claude 建立 dev 連線，測試 CIMD、DCR 與 provided-client 路徑；各角色完成真實 OAuth、tools/list、tools/call、refresh 與 revoke。
5. 通過多 instance、proxy 與權限測試後，再在 prod CMS 啟用。

MCP 請求不依賴 instance affinity。若需要舊協定的 session 相容，另驗證 SDK 的 shared state 行為；不得以單 instance 的記憶體 session 作為可擴展設計。AI tools 設定個別 timeout、每 user/client 速率與併發限制；全域限流需用跨 instance 的機制。

回滾時先關閉 MCP 路由並撤銷必要 grants，再回到前一版本；新增表暫時保留，不以緊急 drop table 作回滾。監控 401/403 比率、token exchange/refresh 錯誤、tool 耗時、DB 壓力與上游 AI 成本，授權頁與 token response 設 `Cache-Control: no-store`。

## 9. 實作階段與完成條件

| 階段 | 工作 | 完成條件 |
| --- | --- | --- |
| A：相容性與權限政策 | 確認 ChatGPT／Claude 實際入口與協定、SDK 與 OAuth library；整理 Post 及服務 ACL | 兩平台相容矩陣定案；鎖定版本；小型連線驗證可建置 |
| B：OAuth 與持久化 | schema/migration、metadata、CIMD/DCR/provided、Google bridge、consent、code/token/refresh/revoke | 兩平台完整授權；重放、跨環境與 cookie/token 隔離測試通過 |
| C：唯讀 tools | context factory、四個核心 tools、schema、欄位與分頁限制 | 所有角色的允許／拒絕案例通過；沒有 Prisma 越權資料回傳 |
| D：連線管理與上線 | grants UI、audit、限流、proxy、多 instance、dev/prod 開關 | 可撤銷連線、可停用回滾；CMS 回歸測試通過 |
| E：AI 與寫入擴充 | 逐服務審查、成本限制；草稿寫入與版本衝突控制 | 每個新增 tool 有明確權限、輸出與副作用測試，再個別開放 |

### 必要驗收案例

| 類別 | 案例與預期 |
| --- | --- |
| 登入隔離 | Google token、CMS cookie 或偽造 session 不能存取 `/mcp`；MCP token 不能登入 CMS 或呼叫受保護 GraphQL |
| 既有使用者 | 非名單 Google 帳號、空 User DB、已刪除帳號皆不能透過 MCP 取得 grant；不自動 bootstrap admin |
| OAuth 綁定 | 錯誤 state/nonce/PKCE、client、redirect URI、resource、issuer、過期 transaction 都拒絕 |
| 同意與 CSRF | client A 的同意不能給 client B；取消不發 code；表單 CSRF、iframe 誘導與 transaction 替換無效 |
| 重放與併發 | 同一 code 被兩個 instance 同時兌換只成功一次；refresh 重用撤銷 family |
| 權限變更 | 撤銷 grant、停用 client、刪除 User 或角色調降後，後續請求立即受限 |
| 資料範圍 | editor/contributor 以搜尋、單筆 ID、關聯、向量候選皆無法取得他人文章；admin/moderator 依政策可讀 |
| 欄位範圍 | 不回傳 password、OAuth store、使用者清單、未允許的內部欄位；正常關聯查詢不間接洩漏 |
| 工具界線 | tools/list 未列出或 feature toggle 關閉的 tool，直接呼叫也不能執行；無 cms:write 或關閉寫入開關時無寫入能力；只有 cms:write 仍不能修改線上文章或發布；新三個 tools 另需 cms:publish 與發布角色 |
| 回應契約 | 查無結果、功能停用、無權讀取、上游 timeout 有一致結果；長文章可繼續讀取 |
| 部署隔離 | 同 image 的非 cms 服務沒有 MCP 路由；dev token 在 prod 無效；無效設定拒絕啟動 |
| 多 instance | 重啟或切換 instance 後可完成 code exchange、refresh 與 revoke；無權限 context 串用 |
| 傳輸 | HTTP/2 proxy、CORS、必要 MCP headers、JSON/SSE、body limit、timeout 與取消行為通過 |
| CMS 回歸 | 原 Google 登入、登出、session 驗證、Post ACL 與既有 feature toggles 行為維持預期 |

測試沿用 repo 既有 Jest 風格，實作時補上可在 CI 執行的明確命令；OAuth 單元測試使用模擬 Google 回應，另在 dev 做實際 Google/client 端到端驗證。資料庫 transaction 與 ACL 測試使用隔離測試 DB，不在正式資料建立測試帳號或內容。

### 雙平台相容驗收矩陣

以下實機驗收全部為「待驗證」，不是完成紀錄；模擬 client 與程式測試另列於維運文件。每次測試記錄平台入口、日期、SDK／協定版本、registration/auth method、遮罩後的 request ID 與結果，不存 code/token/secret。

| 案例 | ChatGPT 必須通過 | Claude hosted connector 必須通過 |
| --- | --- | --- |
| CIMD + public client | 探索 metadata、驗證受信任 client 文件、`none` + PKCE 連線 | 同左，確認 advertised CIMD 與 `none` 可被正確選用 |
| DCR | 明確選 DCR，JSON 登錄後取得 client，重新使用既有連線可成功 | 自動註冊模式可連線；多次新增連線不造成 client／grant 混用 |
| Provided client | 管理頁可用的 provided 模式完成授權，記錄實際 auth method | 自行提供 client ID 的 public 路徑，以及需要 secret 的 confidential 路徑 |
| Client auth 契約 | `none`、basic、post 做 HTTP 層契約測試；實機只宣稱平台實際使用且通過的方法 | 同左；錯 secret、雙重 credentials、confidential 降級均拒絕 |
| Callback 與 issuer | 依管理頁實際 URI 精確比對；成功／錯誤 callback 的 `iss` 一致 | hosted callback 精確比對；另一平台 callback 不可挪用 |
| 登入觸發 | 建立連線可跳 Google；過期時可重新授權；若啟用 tool-level linking，另測其 metadata/error adapter | HTTP 401 啟動登入；HTTP 200 tool error 不列為成功驗收；缺 scope 的 403 challenge 可正確處理 |
| Refresh | 回傳 `expires_in`，到期後取得新 token；新 refresh token 可繼續使用 | 同左，並測提前 refresh 與收到 401 後的 refresh |
| 撤銷與隔離 | 撤銷 ChatGPT grant 後其請求失敗，使用者的 Claude grant 不受影響 | 撤銷 Claude grant 後其請求失敗，使用者的 ChatGPT grant 不受影響 |
| 角色與資料 | 同一 CMS 帳號可見資料與第 5 節一致 | 與 ChatGPT 結果一致，不因平台放寬 ACL |
| 限制與失敗 | CIMD SSRF、metadata 不符、DCR 未核准 callback、錯 resource、state 或 PKCE 被拒 | 同左；冷啟動、proxy 與 OAuth endpoint latency 測試通過 |

若某個實際平台入口不提供某登錄模式，須記錄該入口限制、以另一個官方支援入口驗證或明確標記未驗證，不能把模擬 client 測試寫成該平台已支援。兩平台預設 CIMD 端到端路徑未通過前不得上線。

## 10. 部署驗收前需定案的項目

- ChatGPT 與 Claude 為已確定的第一版目標；開工時記錄實際使用入口、支援協定版本、client registration 設定與 callback 值。
- 已確認本次提供 28 個 tools；editor/contributor 維持只讀寫自己的文章，contributor 僅編輯草稿；admin/moderator/editor 另經 cms:publish 可編輯已發布文章並發布／排程。
- SDK／OAuth authorization server library 的確切版本與是否需要升級 TypeScript。
- 正式 canonical MCP URL、issuer、允許的 redirect URIs，以及各環境設定。
- Grants 管理 UI 的入口與管理員是否可撤銷他人 grants；預設只允許使用者管理自己。
- Audit 保留期間、AI 費用配額及限流值；依實際使用量定案。

這些事項不影響「同 repo、初期同服務、共用 Google 身分但獨立 MCP token」的架構方向。

## 11. 參考資料

外部規範查核日期：2026-11-23。實作前依選定 client 與鎖定 SDK 再確認版本；以下規範要求與本文自訂期限、tool 範圍及資料表提案應分開理解。

1. [MCP Authorization（2026-07-28）](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)：OAuth roles、discovery、resource/token 邊界與 client registration。
2. [MCP Security Best Practices](https://modelcontextprotocol.io/specification/latest/basic/security_best_practices)：每 client 同意、token passthrough、redirect 與 OAuth proxy 風險。
3. [MCP TypeScript SDK：Require authorization](https://ts.sdk.modelcontextprotocol.io/v2/serving/authorization)：resource-server verifier、metadata 與 SDK 責任界線。
4. [OpenAI：Authentication](https://developers.openai.com/plugins/build/auth)：ChatGPT client 登錄、callback、CIMD 驗證方式與 tool-level linking。
5. [Claude：Authentication for connectors](https://claude.com/docs/connectors/building/authentication)：CIMD 條件、discovery、callback、token endpoint 與等待上限。
6. [Claude：Lazy authentication](https://claude.com/docs/connectors/building/lazy-authentication)：HTTP challenge 與 SDK 執行順序。
7. [OpenAI：Upload and submit your plugin](https://developers.openai.com/plugins/deploy/submission)：provided／DCR／CIMD 的連線配置；[Claude：Add a connector](https://claude.com/docs/connectors/custom/add-unlisted)：自訂 connector 的登錄選項。

Repo 依據：本文件第 2 節所列程式碼、`packages/eic/package.json`、根目錄 `package.json`、`packages/eic/environment-variables.ts` 與 `packages/eic/services/google-oauth.test.js`。

發布排程部署補充（2026-11-25）：到期執行入口已實作，但雲端 Cloud Run Job／Cloud Scheduler 尚未建立；部署設定、時間與權限語意見操作文件「修改線上文章、發布與排程」。未配置 worker 時只能儲存 scheduled 狀態，不能宣稱會自動發布。
