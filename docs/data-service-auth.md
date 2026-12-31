# Data Service 的 CMS GraphQL 認證

只在 `ACCESS_CONTROL_STRATEGY=cms` 的 `POST /api/graphql` 啟用。
[Data Services PR #12](https://github.com/e-info-taiwan/data-services/pull/12)
使用執行環境的 Google ID token。Cloud Build 對 EIC 的兩個 CMS 後台設定以下參數。

- `DATA_SERVICE_SUBJECT` 為 Cloud Run 執行帳號 ga-report 的 Google unique ID，與 Scheduler 呼叫 data-service 的身分分開。
- `DATA_SERVICE_AUDIENCE` 為下表對應的 CMS origin，不含路徑或結尾斜線。

任一參數未設定時，服務帳號認證停用。Google 驗證程式檢查簽章、簽發者與受眾，CMS 另比對固定的 sub 與效期。請勿從請求標頭推導受眾。帶有 cookie 的請求走既有登入流程。

## 部署順序

1. 先部署 Dev CMS，確認部署版本有上述兩個參數。確認 data-service 的映像已包含 PR #12。舊版仍會呼叫移除的帳密登入 mutation。
2. 在 data-service 將 `SCHEDULED_POSTS_GQL_ENDPOINT` 和 `RSS_CMS_GQL_ENDPOINT` 同時設為下表對應的 origin 加上 `/api/graphql`。保留一般查詢用的 `GQL_ENDPOINT`。指向 Preview 的請求不經本認證流程。
3. 先確認待發布清單，恢復後下一次排程可能批次發布積壓文章。用 Dev 驗證發稿和 RSS，檢查實際發布數及過期清理結果，再推進 Prod。若完全沒有未公開文章，PR #12 的零筆檢查仍會回報 502。
4. 若需停用，移除 CMS 的 `DATA_SERVICE_SUBJECT` 並確認新 revision 已接收流量。個人登入不受影響。

| 環境 | CMS origin |
| --- | --- |
| Dev | https://eic-info-cms-dev-1090198686704.asia-east1.run.app |
| Prod | https://eic-info-cms-prod-1090198686704.asia-east1.run.app |

兩環境目前共用 ga-report。不同 audience 能阻擋跨環境重播，但共用身分仍可分別申請兩種 token。若要隔離兩環境，應拆分執行帳號並同步調整 Cloud Build 的 subject。

## 維護

`services/data-service.ts` 比對完整 GraphQL 文件，僅執行固定查詢。變更 Python 查詢、選取欄位或變數格式時，請同步更新文件及測試。服務帳號不能取得後台角色。Post 僅允許發布已到期的預約文章，未公開文章只提供總數。RssArticle 僅開放收集流程用到的欄位，刪除限台北時間三個月以前的資料，沒有發布時間則以抓取時間判斷。

在 `packages/eic` 執行 `node --test services/data-service.test.js`。測試以暫時金鑰驗證簽章，無須下載服務帳號私鑰。
