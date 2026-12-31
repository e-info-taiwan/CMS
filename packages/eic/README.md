# @mirrormedia/lilith-eic

## 開發設計文件

- [MCP 開發設計](../../docs/mcp-development.md)：共用 Google 登入的 MCP 架構、ChatGPT／Claude OAuth 相容、tools、權限與驗收規劃。
- [MCP 設定與操作](mcp/README.md)：28 個 tools（查詢、AI、圖文編輯、發布／排程、照片上傳與分類標籤維護）、scopes、部署與驗證狀態。

## Preface
此Repo
- 使用[KeystoneJS 6](https://keystonejs.com/docs)來產生CMS服務。
- 串接 Cloud Build 產生 Docker image 和部署到 Cloud Run 上。

cloud builds:
- []()

cloud runs:
- []()

## Environment Variables
關於 lilith-readr 中使用到哪些環境變數，可以至 [`environment-variables.ts`](https://github.com/mirror-media/Lilith/blob/main/packages/readr/environment-variables.ts) 查看。

### Google OAuth 公開頁面

當 `ACCESS_CONTROL_STRATEGY=cms`（預設值）時，Express 會在後台登入檢查前提供三個公開頁面。文案與樣式位於 [public-pages.ts](express-mini-apps/public-pages.ts)。

| Google Auth Platform 品牌欄位 | Dev 驗收網址 |
| --- | --- |
| 應用程式首頁 | https://cms-dev.e-info.org.tw/about |
| 應用程式隱私權政策連結 | https://cms-dev.e-info.org.tw/privacy |
| 應用程式服務條款連結 | https://cms-dev.e-info.org.tw/terms |

部署後使用無痕視窗逐頁確認可直接閱讀、導覽連結可用，並確認 `/` 仍要求登入。正式設定品牌前，請核對資料使用、保留與刪除規範、支援信箱和正式 CMS 網域上的三個網址。部署程式不會自動更新 Google 的發布狀態。

### Google OAuth 登入設定
CMS 後台採用 Google OAuth 2.0（Authorization Code + PKCE + OIDC `nonce` 驗證）登入，並比對 `User` list 中的 `email` 與 `role` 權限：

```
GOOGLE_OAUTH_CLIENT_ID=your-google-oauth-client-id.apps.googleusercontent.com
GOOGLE_OAUTH_CLIENT_SECRET=your-google-oauth-client-secret
GOOGLE_OAUTH_REDIRECT_URI=https://your-cms-domain/api/auth/google/callback
SESSION_SECRET=your-random-secret-at-least-32-characters-long
```

- 在 Google Cloud Console 建立 OAuth 2.0 用戶端 ID（Web application），並將 `https://<your-cms-domain>/api/auth/google/callback`（本機開發為 `http://localhost:3000/api/auth/google/callback`）加入「已授權的重新導向 URI (Authorized redirect URIs)」。
- 僅限已存在於 CMS `User` list 中的 Gmail / Google 帳號可登入，並沿用該 `User` 設定的 `role`；若資料庫中尚無任何 `User`（`count === 0`），第一位通過 Google OAuth 驗證的使用者會自動建立為 `admin`。

### CDN cache invalidation
本專案支援兩種 CDN 失效方式，擇一設定即可：

1) **HTTP invalidation server**（既有方式）
- `INVALID_CDN_CACHE_SERVER_URL`：例如 `https://invalidate-cdn.example.com`
- 由 CMS 在寫入後呼叫 `${INVALID_CDN_CACHE_SERVER_URL}/post` 等路由

2) **直接呼叫 GCP URL map invalidation**（新增）
- `INVALIDATE_CDN_PROJECT_ID`：GCP project id
- `INVALIDATE_CDN_URL_MAP_NAME`：URL map 名稱（例如 `eic-web-url-map`）
- `INVALIDATE_CDN_ROUTE_PREFIX_CONFIG`：JSON 字串，路由前綴設定，例如：
```
{"post":"/post","ampPost":"/amp/post","event":"/event","infoGraph":"/infographic","poll":"/poll","timeline":"/timeline","newsletter":"/newsletter","topic":"/topic"}
```
- 需確保執行環境已具備 `@google-cloud/compute` 需要的授權（例如 Cloud Run service account 權限）

> 若 `INVALID_CDN_CACHE_SERVER_URL` 有設定，會優先使用 HTTP invalidation；否則改用 GCP URL map invalidation。

### Tag embedding and similarity check

Tag 會使用 Vertex AI 產生文字向量，用於避免新增語意上太接近的標籤。

在 CMS 建立或修改 Tag 名稱時，Create/Edit form 會有「檢查相似標籤」checkbox，預設勾選。若系統判斷已有極度相似的 tag，但編輯者確認仍需新增或改名，可以取消勾選後送出；這只會略過當次 similarity check，儲存後欄位會自動回到勾選狀態。

目前採用的模型與欄位：

- Model：`gemini-embedding-001`
- Dimension：`1536`
- DB 欄位：`Tag.textEmbedding3Small`，型別為 `vector(1536)`
- 距離計算：PostgreSQL pgvector cosine distance `<=>`

雖然欄位名稱仍為 `textEmbedding3Small`，實際內容會由 Vertex AI `gemini-embedding-001` 產生。暫時沿用此欄位是為了避免再新增 migration；未來若要整理命名，可另外規劃欄位 rename / data migration。

相關環境變數：

```
TAG_VERTEX_PROJECT=your-gcp-project
TAG_VERTEX_LOCATION=us-central1
TAG_VERTEX_EMBEDDING_MODEL=gemini-embedding-001
TAG_VERTEX_EMBEDDING_DIMENSION=1536
TAG_SIMILARITY_DISTANCE_THRESHOLD=0.08
TAG_SIMILARITY_CHECK_LIMIT=5
```

`TAG_VERTEX_PROJECT` / `TAG_VERTEX_LOCATION` 未設定時，會 fallback 到 `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION`。執行環境的 service account 需具備呼叫 Vertex AI 的權限。

`TAG_SIMILARITY_CHECK_ENABLED` 預設為關閉。原因是 similarity check 依賴既有 tags 都已有 embedding；第一次部署或重算 embedding 前，應先完成 backfill，再開啟：

```
TAG_SIMILARITY_CHECK_ENABLED=true
```

Backfill 現有 tags：

```
yarn workspace @mirrormedia/lilith-eic run backfill-tag-embeddings --dry-run
yarn workspace @mirrormedia/lilith-eic run backfill-tag-embeddings
```

預設只補 `textEmbedding3Small IS NULL` 的 tags。若需要重算全部 tags：

```
yarn workspace @mirrormedia/lilith-eic run backfill-tag-embeddings --force
```

目前 tags 數量約數千筆，適合直接用 `gemini-embedding-001` 線上逐筆 backfill。若未來資料量成長到數十萬筆以上，需重新評估是否改用支援 batch prediction 的 embedding model 或另外設計分片式 backfill worker。

### Post document vector

`PostVector` 會保存文章層級的語意向量，供後續報題建議、相似文章搜尋使用。Post 建立或更新後，CMS 會從標題、副標、前言、內文、section、categories、tags 組合出索引文字，產生 `document` 類型的向量並寫入 `PostVector.embedding`。

目前採用的模型與欄位：

- Model：沿用 `TAG_VERTEX_EMBEDDING_MODEL`，預設 `gemini-embedding-001`
- Dimension：沿用 `TAG_VERTEX_EMBEDDING_DIMENSION`，預設 `1536`
- DB 欄位：`PostVector.embedding`，型別為 `vector(1536)`
- 距離計算：PostgreSQL pgvector cosine distance `<=>`

Post hook 受 `FEATURE_TOGGLE_POST_VECTOR=true` 控制。第一次部署或需要補齊既有文章時，先執行：

```
yarn workspace @mirrormedia/lilith-eic run backfill-post-vectors --dry-run
yarn workspace @mirrormedia/lilith-eic run backfill-post-vectors
```

預設會用 `sourceHash` 跳過內容未變的文章。若需要全部重算：

```
yarn workspace @mirrormedia/lilith-eic run backfill-post-vectors --force
```

Admin UI 另有 `/post-idea-suggestions` 報題建議頁。使用者輸入發想後，CMS 會先呼叫 Gemini 將文字整理成結構化提案，再用 Vertex embedding 查 `PostVector` 找相似文章。

相關環境變數：

```
GEMINI_API_KEY=your-gemini-api-key
GEMINI_MODEL=gemini-2.5-flash
POST_IDEA_SUGGESTION_MAX_DISTANCE=0.62
POST_IDEA_SUGGESTION_CANDIDATE_LIMIT=50
POST_IDEA_SUGGESTION_RESULT_LIMIT=10
```

### Photo vector similarity

`Photo.imageVector` 使用 pgvector cosine distance (`<=>`) 尋找場景或語意相似圖片。CMS 只會回傳距離小於等於門檻的照片，避免在沒有真正相近圖片時仍硬取最近的 N 張。

相關環境變數：

```
PHOTO_SIMILARITY_MAX_DISTANCE=0.12
PHOTO_SIMILARITY_RESULT_LIMIT=10
```

CMS 的 pHash 區塊會即時用 `Photo.phash` 查詢並分成兩組：

- 完全相同：64-bit Hamming distance `<= 2`
- 近似重複：64-bit Hamming distance `3..8`

`possibleDuplicates` 是 image-processor 寫入的 legacy JSON，不會影響 CMS 目前的 pHash 顯示分流。

### Photo image label tags

`Photo.imageLabelSuggestions` 由 image-processor 寫入 Google Vision `LABEL_DETECTION` 結果，CMS 不會把這些英文 label 直接當正式 `Tag`。

Photo 編輯頁的「圖片建議標籤」會提供兩個人工操作：

- 比對既有 Tags：呼叫 Gemini 將 Vision label 翻成台灣繁體中文，再用 `Tag.name` exact match；若沒有 exact match 且 `FEATURE_TOGGLE_TAG_VECTOR=true`，會用既有 `Tag` embedding 找距離小於等於 `TAG_SIMILARITY_DISTANCE_THRESHOLD` 的 Tag。
- 套用匹配 Tags：只會把匹配到的既有 `Tag` connect 到 `Photo.tags`，不會自動建立新 Tag。

Google Vision 偵測到 `Person`、`People`、`Human` 等人物相關標籤時，CMS 會統一顯示並比對為「人物」；資料庫中需先有同名的 `Tag`，才能透過「套用匹配 Tags」連結至圖片。

## Getting started on local environment
### Start postgres instance
在起 lilith-readr 服務前，需要在 local 端先起 postgres database。
而我們可以透過 [Docker](https://docs.docker.com/) 快速起 postgres database。
在電腦上安裝 Docker 的方式，可以參考 [Docker 安裝文件](https://docs.docker.com/engine/install/)。
安裝 Docker 後，可以執行以下 command 來產生 local 端需要的 postgres 服務。
```
docker run -p 5433:5432 --name lilith-readr -e POSTGRES_PASSWORD=passwd -e POSTGRES_USER=account -e POSTGRES_DB=lilith-readr -d postgres
```

註：
`POSTGRES_PASSWORD`, `POSTGRES_USER` 和 `POSTGRES_DB` 都可更動。
只是要注意，改了後，在起 lilith-readr 的服務時，也要更改傳入的 `DATABASE_URL` 環境變數。

### Install dependencies
我們透過 yarn 來安裝相關套件。
```
yarn install
```

### Start dev instance
確定 postgres 服務起來和相關套件安裝完畢後，可以執行以下 command 來起 lilith-readr 服務
```
yarn dev
// or
npm run dev
```

如果你的 database 的設定與上述不同，
可以透過 `DATABASE_URL` 環境變數傳入。
```
DATABASE_URL=postgres://anotherAccount:anotherPasswd@localhost:5433/anotherDatabase yarn dev
// or
DATABASE_URL=postgres://anotherAccount:anotherPasswd@localhost:5433/anotherDatabase npm run dev
```

成功將服務起來後，使用瀏覽器打開 [http://localhost:3000](http://localhost:3000)，便可以開始使用 CMS 服務。

### GraphQL playground
起 lilith-readr CMS 服務後，我們可以透過 [http://localhost:3000/api/graphql](http://localhost:3000/api/graphql) 來使用 GraphQL playground。

### Start GraphQL API server only
我們也可以單獨把 lilith-readr 當作 GraphQL API server 使用。
透過傳入 `IS_UI_DISABLED` 環境變數，我們可以把 CMS WEB UI 的部分關閉，只留下 GraphQL endpoint `/api/graphql`。
```
IS_UI_DISABLED=true npm run dev
```

### Access control
透過 `npm run dev` 起服務時，預設是起 CMS 的服務，所以我們必須是登入的狀態下，才能使用 GraphQL endpoint `http://localhost:3000/api/graphql`。
若是在登出的狀態下，我們是無法使用 GraphQL API 的。

除了 `cms` 權限控管模式，我們可以使用 `ACCESS_CONTROL_STRATEGY` 環境變數來切換不同的 GraphQL API 權限控管的模式。
例如：
```
ACCESS_CONTROL_STRATEGY=gql npm run dev
```
切換成 `gql` 模式後，GraphQL API server 就不會檢查使用者是否處於登入的狀態（意即 GraphQL API server 會處理所有的 requests）。
注意：`gql` 模式的使用上，需要搭配「不允許外部網路的限制」來部署程式碼，以免門戶大開。

## How we upload images
請見[圖片上傳與 resize — 以 openwarehouse-k6 為例](https://paper.dropbox.com/doc/resize-openwarehouse-k6---BgSS7fZlve8ejXyx8NAwLQ0eAg-nEMMAMYOoMLvaaI2bcyBf)。

### Troubleshootings
#### Q1: 我在 `packages/*` 資料夾底下跑 `yarn install` 時，在 `yarn postinstall` 階段發生錯誤。

A1: 如果錯誤訊息與 `@mirrormedia/lilith-core` 有關，可以嘗試先到 `packages/core` 底下，執行
  1. `yarn build`
  2. `yarn install`

確保 local 端有 `@mirrormedia-/lilith-core` 相關的檔案可以讓 `packages/*` 載入。

## Patch

### 目前使用 patch-package 讓 keystone admin UI (keystone-6/core 5.2.0) 可以在手機版進行編輯，該功能已在 keystone-6/core 5.5.1 新增，日後更新 keystone 板上時可移除。


### 暫時隱藏圖片 AI 與報題建議

`FEATURE_TOGGLE_PHOTO_VECTOR=false` 會隱藏圖片的 pHash／比對、向量狀態、
Vision 結果與狀態、圖片自動標籤按鈕（包含列表）。DB 與已回填資料保留。

`FEATURE_TOGGLE_POST_IDEA_SUGGESTIONS=false` 獨立停用報題建議：導覽列隱藏、
頁面回到 Dashboard、mutation 拒絕請求，不影響文章標籤建議。未設定此開關時
沿用 `FEATURE_TOGGLE_POST_VECTOR`，保持 dev 原有行為。UI 從 runtime GraphQL
取得布林開關，不把 server environment config 打包到前端。
