# EIC CMS MCP

37 個 tools 已實作（管理角色最多 37 個，editor 最多 35 個；依 scopes／功能開關再過濾），MCP／AI／寫入三個開關預設關閉。與 CMS 同 repo、同服務，沿用 Google 登入及既有 User；MCP 自行簽發 opaque bearer token，不接受 Google token 或 CMS cookie 直接呼叫 tools。完整架構及上線驗收項目見 [開發設計](../../../docs/mcp-development.md)。2026-12-09 新增項目及參考 repo 對照見 [CMS 上稿功能補齊](../../../docs/mcp-editor-comparison.md)。

## CMS 文章編輯助手

從首頁、文章列表、新增文章或既有文章開啟右側「編輯助手」。使用同源的 `POST /api/editor-assistant` 和 Google CMS session。瀏覽器不用設定外部服務或取得 MCP token。外部 `/mcp` 仍只接受 OAuth。兩個入口共用 `executeTool`、`toolVisible`、Keystone ACL、AI 與寫入配額。每次請求都重新查詢帳號和文章存取權，admin、moderator 可處理可見文章，editor 僅限自己建立的文章。contributor 無助手操作權。舊密碼 session 仍須先用 Google 登入。

- `MCP_ENABLED=true` 並設定同源的 `MCP_OAUTH_ISSUER` 後顯示入口。既有 Post 需先有 ID。Keystone 5.2.0 的 ItemPage patch 透過標題 controller 掛載表單元件，升級時請驗證表單回填、唯讀和未儲存狀態。開發環境更新 patch 後需套用根目錄 patches 並重新建置 Admin UI。
- 「推薦相關文章」先比對當前表單標籤，沒有標籤或筆數不足時，若已開啟 `FEATURE_TOGGLE_POST_VECTOR`，會以已儲存的文章向量補齊。摘要與自然語言指令需 `MCP_AI_TOOLS_ENABLED=true` 和伺服器 `GEMINI_API_KEY`，模型沿用 `GEMINI_MODEL`。「建議標籤」還需要 `FEATURE_TOGGLE_TAG_VECTOR`、`FEATURE_TOGGLE_POST_VECTOR` 與既有向量服務。AI 會收到文章文字，未儲存內容只隨當次請求傳入，助手不保存對話或稿件快照。
- 摘要以純文字取代前言，標題可透過編輯指令改寫。標籤和相關文章僅追加勾選項目，尚未建檔的標籤列為參考。按「套用」後仍需儲存文章。表單已變動時請重新取得建議。
- `MCP_WRITE_ENABLED=true` 時，草稿與排程文章可在儲存後另行確認發布或排程。確認票據綁定使用者、文章版本、操作及時間，兩分鐘有效，僅能使用一次。排程使用瀏覽器時區並轉成 UTC，仍需部署下方的 `mcp:publish-due` worker 才會到期發布。若確認時連線中斷，先核對文章狀態再操作。

### 對話查詢與修改建議

首頁與文章頁的自然語言訊息使用 `action: agent`。Gemini 可依需求連續呼叫共用 MCP 工具，查詢文章、照片、標籤、分類及本人權限。每次讀取都會重新核對帳號和角色。文章搜尋預設只找已發布且發布時間不晚於現在的文章，依發布時間和 ID 由新到舊排列。editor 的結果限自己建立的文章。

- 例如先問「目前最新已經發表的文章是哪篇？」，再問「幫我找三篇跟它相關的文章」。回覆下方的連結來自工具實際查到的資料。
- 文章頁可以先查「最新十張圖片」，再說「用第二張當首圖」。標題、前言、首圖、標籤或相關文章由 `propose_edit` 提出修改，伺服器重新核對關聯 ID。套用只會更新開啟中的表單。模型無法直接呼叫建立、儲存、發布、排程或確認操作。
- 瀏覽器送出最近六輪問答及結果 ID。Gemini 可收到這些內容、目前表單的稿件文字與查詢結果。單次提問至多五輪模型回應、六個模型工具呼叫，每次搜尋最多 30 筆。聊天沿用 AI 配額，另行使用 AI 工具會計入工具配額。
- 貼入 Google Docs／Drive 連結或調整已開啟的新稿預覽時，沿用文件匯入與人工確認流程。需回到一般查詢時，先建立草稿或取消預覽。

### 查詢進度與推薦來源

- 抽屜以 `Accept: application/x-ndjson` 接收工具開始、結束及最終回答。展開已完成的查詢可查看工具名稱和筆數。未指定此格式的客戶端仍收到 JSON。工具事件不含查詢參數、文章內容或憑證。
- Gemini 讀取的工具時間與引用卡片都使用台灣時間。外部 MCP 仍傳回標準 ISO 時間。對話支援 Markdown 清單、粗體及 HTTP(S) 連結，禁止執行原始 HTML 和載入外部圖片。
- `find_related_posts` 在共同標籤結果後追加向量候選，分別標示 `method: tags` 和 `method: vector`。向量搜尋沿用報題功能的模型、距離門檻、候選上限及分類排除規則，使用 PostVector 既有 document 向量，不會即時產生向量。原文未建索引或合格候選不足時，可能少於要求筆數。所有候選限近五年已發布且有權讀取的其他文章。

### 在對話建立新稿

輸入「幫我用 https://docs.google.com/document/d/DOC_ID/edit 的內容建立一篇草稿，圖片使用 https://drive.google.com/file/d/PHOTO_ID/view」。首次需在新分頁完成 Drive 授權，回來按「已授權，繼續」。一次匯入一份 Docs。另貼的 Drive 圖片只用作首圖，文件內的圖片會自動放在內文。僅瀏覽雲端硬碟不會啟動匯入。

- 「查看內文」可核對段落、粗體、斜體、底線、刪除線、上下標、文字及背景顏色、HTTP(S) 連結、清單層級、表格與圖說。內文直接轉為 Draft.js，AI 僅處理標題和前言。標題對應 CMS 的 H2 到 H4。字型、字級、行距、分頁及編號樣式依 CMS 顯示。段落中的圖片會切開文字，以獨立圖片區塊呈現。浮動圖片放在所屬段落前。合併儲存格補空格，含圖片或巢狀表格的表格按儲存格順序展開。請核對預覽提示。
- 圖片下方標有「圖說：」「圖片來源：」「攝影：」等的段落會轉成含樣式和連結的圖說。其他情況優先使用圖片描述或標題，未辨識的段落保留在內文。相同位元組的圖片在同一次建稿只上傳一次，可有不同圖說。不同次匯入不比對既有圖庫。
- 每份文件最多 5 萬 UTF-16 單位、500 個頂層區塊、50 個圖片位置、20 張不同內嵌圖（合計 16 MiB）。單張圖片限 JPEG、PNG、WebP，最多 5 MiB、4000 萬像素。遇到無法下載或不支援的圖片會停止匯入。後端只從 Google 的暫時圖片網址讀取，不使用文件作者指定的來源網址。簽章以格式、文字與圖片內容核對，不依賴暫時網址。確認時重新讀取，再將圖庫 Photo ID 寫入 Draft.js 圖片實體。每張圖都計入 MCP 寫入配額。

需要開啟 MCP 寫入。啟用 AI 時，伺服器會把指令（已替換分享連結）、文件名稱與文字交給 Gemini 擬標題及前言，可繼續要求改標題、調整前言或貼另一張首圖。未啟用 AI 時直接匯入文件，使用檔名為標題。對話暫存於目前頁面。按「建立草稿」前只讀取來源並預檢，確認時會驗證十分鐘有效的簽章、重新讀取來源並核對內容與使用者權限。透過同一筆資料庫交易執行 `upload_photo` 和 `create_post_draft`，不改目前文章。若資料庫回滾，外部儲存空間仍可能留有已上傳的檔案。

### Google 雲端硬碟（僅 CMS 抽屜）

使用「開啟 Google 雲端硬碟」進入檔案清單。首次請按「前往 Google 授權」，選擇與 CMS 相同的 Google 帳號，完成後回到原分頁按「重新整理」。使用者可以搜尋檔名、瀏覽資料夾、貼上 Google 檔案網址或中斷連線。單純瀏覽不會將檔案內容傳給模型，也不會新增到文章。外部 MCP 不會取得 CMS 使用者的 Google 權限。

- 在 CMS 登入用的 Google Cloud 專案啟用 Drive API、Docs API、Sheets API。既有 OAuth Web Client 使用同源的 `/api/auth/google/callback`，`GOOGLE_OAUTH_REDIRECT_URI` 的 origin 需與 `MCP_OAUTH_ISSUER` 一致。一般登入維持原範圍。另於 OAuth 同意畫面設定 `https://www.googleapis.com/auth/drive.readonly`。這是受限制範圍，對外提供前請核對 [Google 的審核與安全評估要求](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)。
- 授權只要求線上讀取。伺服器使用加密的 `drive-grant` 記錄，綁定 CMS 登入工作階段、使用者及短效 HttpOnly cookie，最長一小時，不保存 refresh token。中斷連線會使這次 CMS 授權失效。過期記錄由既有 `mcp:cleanup --apply` 清理。若需撤銷 Google 對應用程式的授權，請在 Google 帳戶管理。
- 預覽 Docs 分頁、段落及表格文字、文字檔、JPEG／PNG／WebP／GIF，以及 Sheets 各工作表的格式化值。文字最多顯示 10 萬字元，單次 Google 回應上限 8 MiB。試算表預設讀取前 50 列、10 欄，可改填 A1 範圍，每次最多 100 列、26 欄。受下載限制或其他格式提供 Google 原檔連結。

## 已提供的功能

| 項目 | 行為 |
| --- | --- |
| 傳輸 | `/mcp`，官方 `@modelcontextprotocol/sdk@1.30.0`，stateless Streamable HTTP，POST 回 JSON；GET/DELETE 回 405，不提供舊 SSE endpoint |
| 協定基準 | 自動測試使用 `2025-11-25`；其他版本由 SDK 協商，未宣稱通過 2026 版協定完整驗收 |
| Discovery | `/.well-known/oauth-protected-resource/mcp`、相容根路徑及 `/.well-known/oauth-authorization-server` |
| OAuth | Authorization Code + PKCE S256、精確 resource/redirect 綁定、Google 登入、逐 client 同意、CSRF、`state`、`iss` |
| Clients | allowlist CIMD + `none`；allowlist DCR + `none`；預先配置的 public／`client_secret_basic`／`client_secret_post` clients |
| Token | SHA-256 hash 儲存、access 預設 15 分鐘、grant／refresh 最長 30 天、refresh rotation／重放撤銷整個 grant |
| 連線管理 | 登入後開啟 `/mcp-connections`，撤銷自己的單筆或全部連線；不影響其他人的連線 |
| 授權邊界 | 每次 MCP HTTP 請求重新讀取 User、角色、client 與 grant；MCP 登入不允許空 User DB bootstrap admin |

Google client ID 和 MCP client ID 是不同的。兩平台共用同一套 OAuth server；相容層處理登錄、token endpoint client authentication 及 challenge，不複製 Google 登入。

ChatGPT 與 Claude 皆使用連線前授權：未驗證請求回 **HTTP 401 + `WWW-Authenticate`**。Tool descriptors 同時提供 `securitySchemes`／`_meta.securitySchemes`。此版不提供匿名 tools 或 tool-level lazy linking；不以 HTTP 200 的 tool error 取代 OAuth challenge。`private_key_jwt` 和任意公開 DCR 不在目前範圍；已核准的 native CIMD client 支援限定 loopback callback。

| Tool | 範圍 |
| --- | --- |
| `compose_article` | 使用 `cms:ai` 將提供的文字整理成標題、前言和內文，不讀取網址或寫入。 |
| `assist_post` | 以已儲存文章產生摘要或編輯建議。需要 `cms:ai`，僅回傳文字或建議操作，不會寫入。 |
| `get_current_user` | 目前 user ID、名稱、角色、scopes；不列其他使用者或 email |
| `search_posts` | 標題關鍵字、state、publishTime 起訖。預設 ID 遞增，order=publishTime_desc 依發布時間及 ID 降冪，每頁最多 50 筆 |
| `get_post` | 單筆文章、version、brief、DraftJS 純文字內文；每次最多 8,000 字元，用 `nextCursor` 接續；非 contributor 另回傳各最多 100 筆標籤／分類／作者關聯，以及首圖、OG 圖、專題等；contentImages 提供最多 100 筆內文圖片 ID、圖說及 blockIndex，並非完整富文字匯出 |
| `search_photos` | 依圖片名稱搜尋，建立時間由新到舊，同時間依 ID 降冪，無建立時間的舊圖排最後。限 admin、moderator、editor，僅需 `cms:read` |
| `search_tags` | 名稱關鍵字，ID 遞增，每頁最多 50 筆；contributor 禁用 |
| `check_tag_similarity` | 比對既有標籤向量，候選再次通過 Tag ACL，回傳名稱與距離；contributor 禁用 |
| `find_similar_rss_articles` | 先確認 `postId` 可讀，以既有標題向量比對最近三個月 RSS，再經 RSS ACL 回傳來源／連結／摘要；contributor 禁用 |
| `suggest_post_idea` | 第一輪產生結構化提案與關鍵詞；第二輪傳相同 input + selectedKeywords，分析可讀的參考文章，回傳涵蓋面與建議；可供四種角色使用 |
| `create_post_draft` | 新增圖文草稿及照片／標籤／分類／專題／署名／地點關聯；伺服器固定 draft、目前 publishTime 及登入者，必填 idempotencyKey |
| `update_post_draft` | `postId`、`expectedVersion`、`changes`、`idempotencyKey`；只更新可讀的草稿，沿用 CMS 編輯鎖，版本不符拒絕覆寫 |

| `update_post` | 修改 draft／published／scheduled 的內容與關聯，保留 state 及 publishTime；需 cms:publish |
| `publish_post` | 立即發布 draft／scheduled，publishTime 設為伺服器目前時間；需 cms:publish |
| `schedule_post` | 設定或修改 draft／scheduled 的未來發布時間，建立持久排程；需 cms:publish |
| `search_editorial_items` | kind 固定為 photo/tag/section/category/classify/author/location/topic；名稱查詢、每頁 1–50 筆、nextAfterId，回傳簡要資料與 version |
| `get_editorial_item` | kind + id 讀取完整允許欄位與 version，供更新前確認 |
| `upload_photo` | 實際 JPEG/PNG/WebP 檔案 base64、filename、mimeType、name、可選 description/tagIds；回傳 Photo ID、檔案資訊及 version |
| `update_photo` | 修改名稱、圖說、完整 tagIds；不替換原始檔案 |
| `create_tag` / `update_tag` | 名稱、簡介、首圖、是否精選、排序；沿用 CMS 重複名稱驗證與向量 hook |
| `create_section` / `update_section` | 大分類名稱、英數 slug、描述、樣式、首圖、排序、showInHeader |
| `create_category` / `update_category` | 中分類及 sectionId、首圖圖說；其他欄位同大分類（沒有 showInHeader） |
| `create_classify` / `update_classify` | 小分類名稱、英數 slug、排序與 categoryId |
| `create_author` / `update_author` | 作者姓名、bio、imageId；依既有 CMS 規則只限 admin/moderator |
| `create_location` / `update_location` | 地點名稱 |

Admin/moderator 依 Keystone ACL 讀文章；editor/contributor **只讀自己建立的文章**，包含單筆查詢。MCP 使用 request-free Keystone context、明確 owner filter 和欄位白名單，不將 MCP body 偽裝成 GraphQL query、不使用 sudo 查內容。游標綁定 user、role、grant、查詢；內文游標另綁定內容 hash，文章修改後應重讀。找不到或不可見的單筆文章均回 `NOT_FOUND`，搜尋無結果回空陣列。

用 `search_photos` 搭配 `{"pageSize":1}` 取得最新圖片，或用 `{"q":"年度回顧","pageSize":5}` 搜尋名稱。每頁預設 20 筆，最多 50 筆。回傳的 `items` 包含 `id`、`name`、`url`（優先使用原圖網址，無檔案時為 `null`）及 `createdAt`。續查時保留原查詢條件，將 `nextCursor` 傳入 `cursor`，直到 `nextCursor` 為 `null`。

輸出限 128 KiB，標題／名稱／摘要有長度上限；`briefText` 最多 4,000 字元。文章 `search_posts` 仍為標題搜尋；相似度及報題由獨立 AI tools 提供。上稿相關工具使用固定欄位白名單；發布與線上內容編輯需額外 cms:publish；不提供刪除、帳號管理或任意 GraphQL。上述共用資料工具限 admin/moderator/editor（作者寫入另限 admin/moderator）；contributor 維持文字草稿功能，不能藉關聯 ID 繞過圖庫／分類／作者／標籤的查詢權限。

## 設定

### e-info dev 部署

dev endpoint 為 `https://cms-dev.e-info.org.tw/mcp`。具備 GCP 權限的管理者可執行
`bash scripts/enable-mcp-dev.sh`：建立獨立的 Secret Manager transaction key、僅授予
現有 dev service account 該密鑰的讀取權，並啟用 MCP／寫入／AI。
腳本不輪替既有密鑰、不修改 prod；Google OAuth 與 SESSION_SECRET 沿用 dev 設定。
ChatGPT、Codex、Claude hosted connector 與 Claude Code 的 CIMD IDs 見下表；Claude hosted connector 也可選 DCR。
DCR 僅允許兩平台的精確 callback，不使用 wildcard。
若平台管理頁提供其他 callback／CIMD URL，必須先審查並明確加入 allowlist。

容器啟動前會執行 `scripts/prepare-runtime-schema.js`。建置和執行環境的照片 AI
開關可能不同，造成 GraphQL filters 不一致；此腳本只更新 GraphQL metadata，
且先要求產生的 Prisma schema 與映像內檔案完全一致，之後仍執行正常 migrations。
Prisma 不一致或 migration 失敗會停止啟動，不會執行 db push 或略過 migration。

2026-12-07 修復既有 dev 映像時，Cloud Run 啟動命令加上相同的 schema 檢查與
GraphQL 同步，以及 `clients.ts` 的 Node 24 DNS callback 相容性修正。
後續建置須一併包含 `clients.ts` 與上述腳本；新映像含腳本後，臨時命令會直接交由 `run.sh` 處理，也可在
新映像部署時用 `--command='' --args=''` 恢復 Dockerfile 的預設入口。

以下為示意值，先於 dev 配置；不要把範例 domain、client ID 或密鑰原樣用於正式服務。

```dotenv
MCP_ENABLED=true
MCP_AI_TOOLS_ENABLED=true
MCP_WRITE_ENABLED=true
ACCESS_CONTROL_STRATEGY=cms
MCP_PUBLIC_URL=https://cms-dev.example.org/mcp
MCP_OAUTH_ISSUER=https://cms-dev.example.org
MCP_OAUTH_TRANSACTION_SECRET=<獨立產生至少32字元的隨機密鑰>

# 沿用 CMS 設定。必須是穩定密鑰及同一 canonical origin 的 callback。
SESSION_SECRET=<既有至少32字元的穩定session密鑰>
GOOGLE_OAUTH_CLIENT_ID=<既有Google OAuth client ID>
GOOGLE_OAUTH_CLIENT_SECRET=<既有Google OAuth secret>
GOOGLE_OAUTH_REDIRECT_URI=https://cms-dev.example.org/api/auth/google/callback

MCP_ACCESS_TOKEN_TTL_SECONDS=900
MCP_REFRESH_TOKEN_TTL_SECONDS=2592000
MCP_DCR_ENABLED=false
```

啟用時需 PostgreSQL、CMS strategy、HTTPS canonical URL、獨立密鑰及至少一種 client 登錄方式；不完整設定會拒絕啟動。Google 舊有 `GOOGLE_CLIENT_ID`／`GOOGLE_CLIENT_SECRET`／`GOOGLE_REDIRECT_URI` 別名仍可使用。Issuer 必須為 origin，不能有尾端 `/`，resource 必須為同 origin 的 `/mcp`。所有 instance 使用相同設定；dev/prod 應使用不同資料庫、URL 及密鑰。若部署在 TLS tunnel 後測試，也需使用正式 HTTPS origin，不能靠 localhost 放寬驗證。

### CIMD

設定 `MCP_CIMD_ALLOWED_CLIENTS` 為兩平台管理頁／官方文件提供的 **完整 metadata URL**，逗號分隔；不支援 wildcard。每個允許 URL 的 client 文件須有一致的 `client_id`、已登錄的 redirect URIs 及 `none` 能力。Web client 的 callback 限該 metadata origin 的 HTTPS URL；明確宣告 `application_type: native` 的已核准 CIMD client，另可使用文件列出的 HTTP loopback callback（僅 `127.0.0.1`、`localhost`、`[::1]`）。支援 plural `token_endpoint_auth_methods_supported` 宣告，仍只選用 `none` + PKCE。

Codex 桌面版使用獨立的 [官方 client metadata](https://chatgpt.com/oauth/codex/client.json)，不是 ChatGPT 網頁版的 client ID。Dev 同時支援 ChatGPT、Codex、Claude hosted connector 與 Claude Code 時，保留既有項目並加入：

```dotenv
MCP_CIMD_ALLOWED_CLIENTS=https://chatgpt.com/oauth/client.json,https://chatgpt.com/oauth/codex/client.json,https://claude.ai/oauth/mcp-oauth-client-metadata,https://claude.ai/oauth/claude-code-client-metadata
```

2026-12-23 已核對官方文件及實際公開 metadata：

| Client | 完整 CIMD client ID | Callback |
| --- | --- | --- |
| ChatGPT web | `https://chatgpt.com/oauth/client.json` | 以該官方文件列出的 HTTPS callback 為準 |
| Codex | `https://chatgpt.com/oauth/codex/client.json` | `http://127.0.0.1:<動態埠>/callback`、`http://localhost:<動態埠>/callback` |
| Claude web／Desktop／Cowork remote connector | `https://claude.ai/oauth/mcp-oauth-client-metadata` | `https://claude.ai/api/mcp/auth_callback` |
| Claude Code | `https://claude.ai/oauth/claude-code-client-metadata` | `http://127.0.0.1:<動態埠>/callback`、`http://localhost:<動態埠>/callback` |

Claude 設定：新增 custom remote connector，URL 填 `https://cms-dev.e-info.org.tw/mcp`，選 OAuth、連線時登入，client 選 CIMD（新版部署且 allowlist 已更新後）或 Automatic registration / DCR（dev 已啟用且 callback 已登錄）。不需填 Google client ID／secret。Claude 的 hosted connector 由 Anthropic 伺服器連線，與 Claude Code 的本機 callback 是不同流程。

Claude 官方 [authentication guide](https://claude.com/docs/connectors/building/authentication) 說明 CIMD 預設選擇、PKCE、scopes、token refresh 與 callback；[custom connector 設定](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) 說明使用者操作。本服務同時 advertise CIMD 與 `none`，不能假設漏加 Claude CIMD allowlist 時一定會自動回退 DCR。Claude metadata 包含的額外 JWT bearer grant 不會被此服務採用；仍只允許 authorization_code／refresh_token + PKCE。

回歸測試以實際官方 metadata 結構驗證 Claude CIMD 與 DCR 的 discovery → consent → code exchange → MCP initialize／tools/list／get_current_user → refresh rotation → revoke，以及 Claude Code 兩種 loopback host。Google／CMS session 與資料庫使用 fixture；**這是協定整合測試，不代表已在使用者 Claude 帳號完成連線驗收**。部署後仍需實際從 Claude 授權並呼叫唯讀 tool；照片附件傳輸另依下方上傳限制驗收。

Native loopback 授權依 RFC 8252 允許 OS 分配的動態埠，但 scheme、host、path、query 必須相同，不接受 credentials 或 fragment；localhost 與 127.0.0.1 不互相替代。授權交易與 authorization code 保存實際完整 callback，token exchange 仍須完全相符（包含埠），並驗證 PKCE。此例外不適用於 DCR、provided client 或 metadata 抓取目的地。

若出現 `invalid_client / Invalid client_id`，先核對授權請求的 client_id 是否在此 allowlist；僅加入 Codex URL 而未部署 native callback 支援仍無法完成連線。現有 Cloud Build 只更新 image，不會自動套用此環境變數；新版 image 與 Cloud Run 的 allowlist 都更新後，從 client 重新發起授權。既有 dev 若只有上述 ChatGPT 網頁版項目，可在新版部署後只更新這一個變數：

```sh
gcloud run services update eic-info-cms-dev \
  --project=mimetic-sweep-456508-k4 --region=asia-east1 \
  --update-env-vars='^|^MCP_CIMD_ALLOWED_CLIENTS=https://chatgpt.com/oauth/client.json,https://chatgpt.com/oauth/codex/client.json,https://claude.ai/oauth/mcp-oauth-client-metadata,https://claude.ai/oauth/claude-code-client-metadata'
```

Resolver 不跟隨 redirect，拒絕非公開 DNS 位址，將已驗證 IP 固定於連線；DNS 最多 2 秒、HTTPS 最多 3 秒、JSON 最多 64 KiB，成功文件於 DB 快取 5 分鐘。若平台未來使用跨 origin callback，需明確審查並擴充政策，不能直接放寬 SSRF/redirect 檢查。

### DCR

```dotenv
MCP_DCR_ENABLED=true
MCP_DCR_ALLOWED_REDIRECT_URIS=https://<平台一的精確callback>,https://<平台二的精確callback>
```

`POST /mcp-auth/register` 接 JSON，client 必須要求 `token_endpoint_auth_method=none`。只接受 allowlist 的完整 callback、authorization_code／refresh_token、code response type 與目前啟用的 scopes；回傳 server 產生的 client ID，不發 client secret。正式雙平台設定應同時配置已核准 CIMD URLs 及 DCR callbacks；以平台管理頁當次顯示的值為準，不從測試 fixture 複製。

### Provided client

`MCP_OAUTH_CLIENTS_JSON` 是 JSON array，例如 public client：

```json
[{"client_id":"eic-chatgpt-dev","client_name":"ChatGPT dev","redirect_uris":["https://<精確callback>"],"token_endpoint_auth_method":"none"}]
```

Confidential client 將 method 設為 `client_secret_basic` 或 `client_secret_post`，並加上 `client_secret_hash`（高熵 secret 的 SHA-256 小寫 hex）。Client 端填原始 secret，server 設定只保存 hash；method 必須與實際 client 一致，不允許 secret 缺省後降級為 public。兩平台各用獨立 client 設定；不要共用 Google secret。輪替 hash 後須同步 client 端憑證；移除配置或 CIMD allowlist 可阻止該 client 後續存取。DCR client 停用可由受控內部管理流程標記對應 `McpRecord` 的 `consumedAt`，此版不開放一般 GraphQL 或使用者管理他人的 client。

`MCP_ALLOWED_ORIGINS` 為逗號分隔的 HTTPS origins，僅在瀏覽器跨 origin 呼叫時配置；不支援 `*`。無 Origin 的伺服器請求仍需 bearer token。

OAuth 瀏覽器導向不需要加入這份 CORS allowlist：`/mcp-auth/authorize` 的 GET／表單 POST，以及 `/mcp-auth/continue` 的 GET，允許跨站或 `Origin: null` 的授權導向，但不向未核准 origin 回傳 CORS 許可。Client、redirect URI、PKCE 與 flow cookie 仍照常驗證；Google 登入／同意／連線撤銷的 POST 仍要求 CMS 同源 Origin 與 CSRF token。若舊版在開啟授權頁時回 `invalid_origin`，需部署此修正後重新發起連線；不要將 `null` 或 wildcard 加到 allowlist。

登入、同意與連線管理的 HTML 頁面使用 `Referrer-Policy: same-origin`，讓瀏覽器同源表單 POST 保留 Origin；若使用 `no-referrer`，瀏覽器會送出 `Origin: null`，導致按下「允許連線」時被拒絕。API 與重新導向回應仍使用 `no-referrer`。部署此修正後，請從 MCP client 重新發起授權以載入新的頁面，不要沿用部署前已開啟的同意頁。

若第一次按「允許連線」留在原頁，第二次顯示 `Login request expired; reconnect your MCP client`，可能是舊版的 `form-action 'self'` 擋住表單 POST 後的跨站 302：第一次 POST 已消耗 transaction，但瀏覽器未到達 callback。授權表單仍保持同源限制；登入、允許及取消的 POST 現改回 HTTP 200 交接頁，再以 meta refresh 發起新的頁面導向，並提供「繼續連線」備援連結。交接頁只使用伺服器建立的登入 URL 或已驗證的 client callback，採 `no-store`、`no-referrer`、禁止 script／form／iframe，保留原 code、state、iss 與一次性兌換規則。這也涵蓋 Google 登入後續跨站跳轉及 native loopback callback，不需放寬 CSP、CORS 或增加環境變數。部署新版後須從 client 重新驗證，已消耗的舊 transaction 不能重用。

2026-12-23 本機 Chrome 回歸：舊 302 流程重現「第一次無反應、第二次過期」；新交接頁第一次即到達跨 origin 回呼，另驗證同源登入入口再跨 origin 跳轉，兩者皆為 GET 且不帶 Referer。這是隔離的瀏覽器 fixture，未代表線上 ChatGPT／Claude 帳號已完成驗收。

## AI 與草稿操作

`MCP_AI_TOOLS_ENABLED`／`MCP_WRITE_ENABLED` 預設為 false，設定為 true 才 advertise 對應 scopes；既有只含 `cms:read` 的 grant 不會自動升權，必須重新連線並在同意頁授權。首次 401 challenge 及未傳 scope 的授權請求會列出目前啟用的功能 scopes。Tools/list 依 grant、role 及功能開關過濾，直接呼叫也重做檢查。

AI tools 同時受 CMS 既有 `FEATURE_TOGGLE_TAG_VECTOR`、`TAG_SIMILARITY_CHECK_ENABLED`、`FEATURE_TOGGLE_POST_VECTOR`、`FEATURE_TOGGLE_POST_IDEA_SUGGESTIONS` 控制。Tag embedding、Post/RSS/PostVector 資料須依既有流程建立；未建立向量時可能沒有候選。報題的候選 SQL 對 editor/contributor 限 owner，文章在進入 Gemini 前再透過 Keystone query ACL 取回；不回傳內部 debug。輸入及可讀摘要可能傳送至既有 Google AI 服務，會使用現有專案配額。

建立草稿的 tool arguments 範例：

```json
{"title":"河川復育採訪計畫","briefText":"預定採訪背景","contentText":"第一段\n第二段","idempotencyKey":"draft-create-request-0001"}
```

更新前呼叫 `get_post` 取得 `version`，再呼叫 `update_post_draft`：

```json
{"postId":"123","expectedVersion":"<get_post回傳的64字元version>","changes":{"title":"更新後的標題"},"idempotencyKey":"draft-update-request-0001"}
```

- `changes` 接受 title、subtitle、briefText／briefBlocks、contentText／contentBlocks、citationsText／citationsBlocks、otherByline、style，以及下方列出的關聯 ID。未傳欄位不變；同一欄位的 Text 與 Blocks 互斥，皆**取代整個對應富文字欄位**。
- 所有內容寫入仍經 Keystone `db.Post` API 的 list／field ACL、validation、tracking、內容轉換、編輯鎖及 afterOperation hooks；不使用 sudo。MCP 固定新增者及 draft 狀態。關聯先查詢可見性，再透過正常 connect/set/disconnect 寫入；Post 的分類歸屬驗證、作者手動排序 hook 仍會執行。
- 更新先鎖 Post row，再讀取及比對版本；version 包含現有欄位、關聯 ID 與 updatedAt，所以 CMS 編輯造成的變動也會使舊 version 失效。兩個 MCP 更新以相同版本競爭時只允許一個成功；此機制不會替原 CMS 編輯器新增版本檢查。
- Prisma 交易透過註冊於 Keystone 的固定 facade 與 AsyncLocalStorage 隔離，內容變更及 idempotency 結果同一交易提交。相同 user/client/tool/key 重試不重複寫入；相同 key 搭配不同參數回 `IDEMPOTENCY_CONFLICT`。紀錄保留 30 天，之後不可依賴該 key 去重。
- `VERSION_CONFLICT` 需重新讀取及確認修改；`NOT_A_DRAFT` 不會將已發布文章改回草稿；`BUSY`／`RATE_LIMITED` 稍後重試。寫入逾時應重用原 idempotencyKey 查回結果，不能產生新 key 盲目重送。
- 現有 afterOperation 可能產生向量／CDN 操作，因此寫入不保證完全無外部費用；資料庫交易上限 45 秒。外部副作用本身無法隨 DB rollback 撤回。AI tool 最多等待 50 秒；逾時不等於已取消上游，lease 保留至工作結束或最多 120 秒。

## 圖片與完整上稿操作

1. `search_editorial_items` 查詢分類、標籤、作者及照片；缺少的資料用相應 create 工具建立。
2. `upload_photo` 上傳實際檔案。範例 arguments（base64 需由 client 讀取實際檔案後編碼）：

```json
{"filename":"river.jpg","mimeType":"image/jpeg","base64":"<檔案的標準base64，不含data:前綴>","name":"河川現況","description":"攝影／王小明","tagIds":["12"],"idempotencyKey":"photo-upload-request-0001"}
```

單檔最多 5 MiB、40 MP、任一邊最多 12,000 pixel；檢查 base64、檔名副檔名、二進位辨識結果、MIME 與尺寸，不接受 SVG、任意 URL 抓圖或本機檔案路徑。這是 MCP JSON tool 的檔案傳輸契約；client 必須能讀取並傳送檔案 bytes，不能假設 ChatGPT/Claude 的附件網址會自動轉為上傳。實際兩平台附件操作仍須實機驗收。

先驗證 bearer／角色才讀取 body。只有可寫入的照片上傳允許最大 7 MiB JSON envelope（涵蓋 base64 膨脹）；其他 MCP method 維持 256 KiB，OAuth 維持 16 KiB。照片透過 Keystone 原生 Upload scalar 及 image storage 儲存，沿用現有圖庫及後續縮圖流程，不另建儲存服務。這不是影像重新編碼或完整解碼掃描。

3. 用回傳的 Photo ID 建立圖文草稿：

```json
{
  "title":"河川復育追蹤",
  "briefText":"現場採訪摘要",
  "heroImageId":"31",
  "ogImageId":"31",
  "sectionId":"2",
  "categoryIds":["8"],
  "classifyId":"19",
  "tagIds":["12"],
  "reporterIds":["5"],
  "contentBlocks":[
    {"type":"heading","level":"2","text":"河岸現況"},
    {"type":"paragraph","text":"第一段報導內容。"},
    {"type":"image","photoId":"31","caption":"河岸復育現場。攝影／王小明","alignment":"center"},
    {"type":"paragraph","text":"第二段報導內容。"}
  ],
  "idempotencyKey":"draft-create-request-0002"
}
```

`contentBlocks`、`briefBlocks`、`citationsBlocks` 支援 paragraph、heading（level 字串 2/3/4）、quote、list_item（ordered 布林與 depth 層級）、image（captionBlock 保留富文字，linkUrl 是點擊目標）、table（rows 為列、儲存格、文字區塊三層陣列）。每個欄位最多 500 個區塊、50 張圖片、合計 50,000 個文字 UTF-16 units；註解文字另限合計 50,000。文字區塊可帶 styles、links、annotations，格式見 [範例](../../../docs/mcp-editor-comparison.md)。圖片 entity 的 URL／尺寸由可讀 Photo 資料產生，圖說同時寫入 captionRichText，前後補齊必要的空段落；不接受任意 DraftJS JSON 或嵌入 HTML。

草稿單筆關聯：heroImageId、ogImageId、sectionId、classifyId、topicId，傳 null 清除。多筆關聯：tagIds、categoryIds、locationIds、reporterIds、stringerIds、translatorIds、reviewerIds、writerIds、sourceIds、relatedPostIds，更新時**完整取代**，[] 清空，省略保留。陣列最多 100 個不重複 ID。相關文章也受 owner／ACL 檢查，editor 不能藉關聯工具存取其他作者的文章。只需換分類或首圖時，changes 只傳相關 ID 即可，原內文圖片與格式保持不變。

4. 維護共用分類或圖庫資訊前，以 `get_editorial_item` 取得 version，再更新：

```json
{"id":"8","expectedVersion":"<get_editorial_item的version>","changes":{"name":"水環境","sectionId":"2"},"idempotencyKey":"category-update-0001"}
```

共用資料的 update 工具也使用 row lock、版本衝突檢查與 30 天 idempotency。`update_category` 改的是全站共用分類；只修改單篇文章分類應使用 `update_post_draft` 的 categoryIds。`VALIDATION_FAILED` 表示 CMS 欄位／關聯驗證拒絕，須檢查重複標籤名稱、分類歸屬及欄位值；不回傳內部 SQL 或 exception 細節。

圖片檔案與資料庫不是分散式交易：若儲存完成後 DB 交易失敗，可能留下未被 Photo 引用的檔案，需依既有圖庫維運流程核對清理；不可直接因網路逾時刪檔，因為交易可能已提交。重試應沿用 idempotencyKey，成功提交不會重複建立 Photo。測試已走真正 Keystone image resolver、實際暫存檔寫入與讀回，以及現有 CMS DraftJS converter；未連接正式 GCS／縮圖服務。

## 修改線上文章、發布與排程

`update_post`、`publish_post`、`schedule_post` 都需要 `cms:read cms:write cms:publish`，且限 admin/moderator/editor；editor 仍只操作自己建立的文章。沿用 `MCP_WRITE_ENABLED` 開關，不新增發布專用開關。舊的 cms:write grant 不會自動升權，須重新連線同意 cms:publish。授權頁已明示會修改前台內容並可到期自動發布。工具 annotations 標示 readOnly=false、destructive=true。

三個工具都先用 `get_post` 取得 version，傳入 expectedVersion 及 idempotencyKey。`update_post` 的 changes 與草稿工具一致，可修改圖文、標籤、分類與署名；省略欄位保持不變，state／publishTime 不可夾帶於 changes。修改已發布文章會直接影響公開內容，保留原發布時間；對已排程文章編輯內容時保留既定時間。archived／invisible 不接受這三種操作。

立即發布（draft 或 scheduled → published）：

```json
{"postId":"123","expectedVersion":"<get_post的version>","idempotencyKey":"publish-request-0001"}
```

排程或重新排程（draft 或 scheduled → scheduled）：

```json
{"postId":"123","expectedVersion":"<get_post的version>","publishTime":"2027-01-01T09:00:00+08:00","idempotencyKey":"schedule-request-0001"}
```

時間必須含時區且嚴格晚於伺服器現在時間，儲存為 UTC；範例代表台灣上午 9 點，UTC 為 01:00。不能以 schedule_post 將已發布文章撤回。即使指定時間已過，使用相同 idempotencyKey 的成功請求重試仍只回傳原操作結果，不重排或重發；要讀取現在狀態，呼叫 get_post。`publicationSchedule` 會提供相符的 MCP 排程 status／publishTime，不暴露排程者 email 或 client 資料。

### 到期執行程式

本 repo 原有 scheduled 狀態，但未包含到期發布 worker。現在提供 `mcp:publish-due`，只處理 MCP 建立的 post_schedule 紀錄，文章狀態與排程在同一 DB 交易儲存。排程紀錄不依賴 access token／grant 存活，不因使用者離線或撤銷 MCP 連線而消失；到期時重新查詢 CMS 帳號、email、角色及文章可見性。帳號刪除／改 email／失去發布角色或文章權限會標為 blocked，需有權限的人重新排程。

```bash
# 先 build，並載入與 CMS 相同的 DB、OAuth 及功能開關設定。
# 預設只回報第一批到期筆數，不修改文章。
yarn workspace @mirrormedia/lilith-eic mcp:publish-due --dry-run
# 實際執行，每批最多 50 筆。
yarn workspace @mirrormedia/lilith-eic mcp:publish-due --apply
```

部署時以相同 CMS image 建立受控 Cloud Run Job，將 container command 覆寫為 `node`、args 設為 `scripts/publish-scheduled-posts.js --apply`；沿用 CMS 的 DB／Cloud SQL、環境變數、Secret Manager 與必要 CDN 權限。透過 Cloud Scheduler 每分鐘呼叫 Cloud Run Jobs Run API，由專用 service account 取得執行該 job 的權限，不新增公開發布 endpoint。每批最多 50 筆、每筆交易最多 45 秒；job timeout 須容納批次上限（例如 40 分鐘），並監控 backlog、failed／blocked。這次只完成程式與文件，**尚未建立或啟用雲端 job／trigger；未配置前只會保存排程，不會自動發布**。不要依賴 Cloud Run request CPU 上的 setInterval 作為準時保證。

每筆工作鎖定 Post row 後再鎖排程紀錄，與人工 MCP 操作相同順序；多個 worker 重疊執行不重複發布。CMS 或 MCP 已改變 state／發布時間時，舊工作取消。到期發布維持原先選定 publishTime，經正常 Keystone mutation 與 hooks，包含編輯鎖、分類驗證、tracking 及 CDN 更新。編輯鎖或暫時錯誤導致的失敗會回滾、保持 pending，下一次執行重試；因此實際可見時間可能晚於排程時間，仍受 worker 頻率、執行與 CDN 延遲影響。於 CMS 將狀態改回 draft 可阻止舊工作發布；改時間後應透過 schedule_post 重新建立相符工作。一次性的 publish_post 可直接提前發布已排程文章。

post_schedule 使用既有 server-only McpRecord，不新增表；每篇文章共用一筆紀錄供重新排程，現有 cleanup 不會刪除它。撤銷 MCP 授權不等於取消已建立的文章排程。

## Migration、啟動與維運

1. 安裝依賴：repo 根目錄執行 `yarn install --frozen-lockfile`。CI 必須能從 registry 取得已鎖定 SDK 與依賴。
2. 依既有流程執行 `yarn workspace @mirrormedia/lilith-eic db-migrate`，套用 `20261123090000_add_mcp_oauth_store`。只新增 `McpRecord` 與索引，不改現有內容。`run.sh` 已改為 migration 失敗即退出。
3. 先保持 `MCP_ENABLED=false` 部署，驗證原 CMS；再僅於 dev CMS 啟用。相同 image 的 gql/preview 服務維持關閉。
4. 將 `https://<canonical-host>/mcp` 設為平台 MCP URL，要求 `cms:read`；AI 加上 `cms:ai`、寫入加上 `cms:write`，發布及線上內容編輯再加上 `cms:publish`；需要 refresh 時另要求 `offline_access`。Google callback 維持原設定；平台 callback 設定於 MCP client，兩者不可互換。
5. 由 CMS 導覽列「MCP 連線」或 `/mcp-connections` 管理授權。授權資訊不由一般 CMS GraphQL/UI 暴露。

第一版以一張 server-only `McpRecord` 表保存不同 kind：client、transaction、code、grant、access、refresh、rate、lease、write_result、assistant-confirm、drive-grant、post_schedule。`key` 唯一；bearer／code／transaction 的識別值只存 hash；payload 為受控 JSON，grant 是 refresh family。Code 兌換使用 row lock + conditional consume；refresh/revoke 固定先鎖 grant，重用 refresh 時須提交撤銷再回錯誤。所有 instance 共用 PostgreSQL，不依賴記憶體 session。

限流使用共享 DB：OAuth 每來源 300 次／15 分鐘、DCR 另限 30 次、MCP 1,500 次。來源使用 socket／Express 的可信 IP；目前未信任外部 `X-Forwarded-For`，經既有 proxy 時可能合併為同一 bucket。AI 另限每 user 10 次／15 分鐘、寫入 30 次；兩類各以共享 lease 限制同一 user 同時一個請求。上線前應依實際 proxy topology 與流量確認限流容量，不能直接 `trust proxy=true`。HTTP/2 proxy 已為 MCP 路徑保留原始 `:authority`／Host，resource/issuer 仍以固定設定產生。

定期清理只刪**已到期**資料，保留已用 refresh hash 至 grant 到期，以維持重放偵測。Client 註冊及停用紀錄不自動刪除：

```bash
# 在已載入目標測試／部署環境 DATABASE_URL 的 shell 執行。
yarn workspace @mirrormedia/lilith-eic mcp:cleanup --dry-run
yarn workspace @mirrormedia/lilith-eic mcp:cleanup --apply
```

預設為 dry run；維運可將 apply 命令納入每日排程，這次未建立任何雲端排程。每批最多刪 1,000 筆，避免一次鎖定整張表。停用 MCP 或回滾版本時保留新增表；密鑰輪替會讓既有瀏覽器 transaction／游標失效，但**不會自動撤銷所有 opaque tokens**，需要中斷存取時須另撤銷 grant 或停用 client。

Tool audit 記錄 server-generated request ID、user ID、client/grant hash、固定 tool 名稱、結果與耗時；不記錄 token、code、cookie、query 或文章。雲端 access log 仍可能含 authorize/callback URL query，部署時須檢查其存取權限、保留與遮罩策略。

## 驗證與目前限制（2026-11-25）

```bash
yarn workspace @mirrormedia/lilith-eic test:mcp
yarn workspace @mirrormedia/lilith-eic build
```

單元及 HTTP tests 使用 MemoryStore、模擬 Google／CMS context；另以真正 Keystone context 驗證 transaction facade 的 session／Prisma 隔離，以真正報題服務驗證隱藏文章不會送入 Gemini。HTTP 測試走真正 Express + SDK middleware/transport，但以記憶體 stream 取代監聽 socket。涵蓋 code/PKCE/resource/redirect 綁定、refresh 重放、撤銷隔離、角色即時變更、CIMD/DCR、三種 client auth、consent/CSRF、metadata、固定 Host、body limit、28 個 tools 的 scope／開關、owner filter、Google bootstrap 邊界、草稿 idempotency／版本競爭、AI 花費限額與併發 lease，以及已發布文章編輯、立即發布、排程時區／狀態／原子儲存、worker 競爭／到期／角色撤銷／編輯鎖／失敗回滾、發布 scope HTTP 呼叫。它們不能證明正式 Keystone 資料權限或 PostgreSQL 多 instance 行為已通過。

另有可選 PostgreSQL 整合測試；只讀取 `EIC_MCP_TEST_DATABASE_URL`，不回退至應用的 `DATABASE_URL`。指向**可丟棄的隔離測試 DB**後執行同一 `test:mcp` 命令；測試會建立隨機 `mcp_test_*` schema、套用新增 migration，以兩個 Prisma connection 驗證 code／refresh 競爭、限流、撤銷、lease 與草稿 idempotency／version 競爭（草稿案例使用隔離最小 Post fixture），最後 drop 該 schema。未設定時明確 skipped。

本次本機驗證：73 個單元／HTTP／Google 回歸測試通過，5 個 PostgreSQL 整合案例因未提供隔離 DB 而 skipped；新增 MCP 模組通過 lint 與獨立 TypeScript 5.9.3 typecheck。Repo 宣告的 TypeScript 4.7 未升級。Keystone server bundle／Admin UI 編譯及 99 個靜態頁面產生成功；直接呼叫官方 CLI API 的 build Promise 亦正常完成。原 `yarn build` 在本機 Node 26 留下一個 Server handle 而未自行退出，診斷 wrapper 在 build 完成後退出 0；標準命令在 CI Node 24 的退出行為仍待確認。PostgreSQL initdb 仍被執行環境拒絕 `shmget`，因此未能執行 DB 整合測試。依賴由既有 npm cache 還原並檢查 lock 依賴閉合；乾淨 CI install 仍需驗證。

上線前尚須完成：乾淨 CI 安裝／完整 build、隔離 PostgreSQL 整合測試、真實各角色 Keystone ACL fixture、Google login/consent、ChatGPT 與 Claude 各自 CIMD／DCR／provided 設定、refresh/revoke、HTTP/2/Cloud Run 多 instance 與冷啟動。**模擬 client 測試通過不等於兩平台實機相容已驗收**；本次未部署、未開啟 MCP、未修改雲端設定。
