# CMS 上稿功能補齊

更新：2026-12-09。參考 [TNF-einfo/einfo-editor](https://github.com/TNF-einfo/einfo-editor) 的 main：`cms.py`、`einfo_submit.py`、`style_check.py`、`server.py`、`mcpb/server/index.js`。本次範圍為 CMS／MCP；Google Docs、GA4、Search Console 獨立資料授權與整合依使用者決定暫緩。本次不新增 Google scopes、OAuth client、DB migration 或環境變數。

## 功能對照

| 參考 repo 能力 | CMS／MCP 的處理 |
| --- | --- |
| CMS 登入、列文章、讀文章 | 原有 OAuth、search_posts、get_post 已提供；保留每次請求檢查 User 與 grant |
| 草稿上稿、照片上傳、分類及署名 | 原有 create_post_draft／update_post_draft、upload_photo、共用資料 tools 已提供 |
| 修改已發布文章、發布、排程 | 原有 update_post／publish_post／schedule_post 已提供；參考投稿流程僅建草稿 |
| 圖片 pHash 與向量重複檢查 | 新增 check_photo_duplicates；索引未完成另行標示，沿用 CMS 距離設定 |
| 既有標籤文字匹配 | 新增 match_post_tags，NFKC／大小寫／臺台正規化，回傳可讀既有標籤 |
| AI 標籤及錯字建議 | 新增 suggest_post_tags，接既有服務，送模型前先以 ACL 過濾內容與標籤 |
| 相關文章建議與連結 | 新增 find_related_posts 及 relatedPostIds；不使用參考程式的公開網站爬取方式繞過 CMS owner 限制 |
| h4、連結、斜體、下拉註解、圖說格式 | contentBlocks 新增文字格式範圍與註解；圖片補 captionRichText 與可編輯空段落 |
| 摘要／參考資料格式 | 新增 briefBlocks／citationsBlocks，沿用同一套安全富文字輸入 |
| dry run、上稿提醒、文字檢查 | 新增 preview_post_draft、check_editorial_style；不自動改稿或寫入 |
| 本機 DOCX 解析、Google Docs tab 匯入、原圖擷取／壓縮 | 本次未移植文件解析器；本機 client 可將稿件轉成結構化 blocks，照片以既有 upload_photo 傳入。Google Docs 匯入暫緩 |
| GA4／Search Console | 暫緩，不擴大 CMS 登入權限 |
| CC 圖庫搜尋、政府網站抓圖、before/after HTML 產生器 | 參考 repo 的額外內容製作工具；本次 CMS 資料操作範圍未納入外部抓取或任意 HTML 嵌入 |
| 桌面瀏覽器 cookie、簽章 binary 自動更新 | 桌面 client 的分發與登入機制；本服務保留既有遠端 MCP OAuth 與 CI/CD |

本次為 6 個新 tools，總數 34；editor 最多 32。實際清單由 scopes、角色及 feature toggles 過濾。

## 新工具

| Tool | 權限／輸入 | 結果與限制 |
| --- | --- | --- |
| check_photo_duplicates | cms:read；admin/moderator/editor；photoId | 需 FEATURE_TOGGLE_PHOTO_VECTOR。回 exact／near／similar 三組及 indexReady；exact 沿用 pHash 距離 0–2，非位元組完全相同證明 |
| match_post_tags | cms:read；admin/moderator/editor；postId、可選 afterTagId | 每次掃描 1,000 個可讀標籤，回該頁前 5 個及 nextAfterTagId；以出現次數排序，同分優先首頁標籤。需跨頁比較才能取得全域結果 |
| suggest_post_tags | cms:read + cms:ai；admin/moderator/editor；postId | 需 MCP_AI_TOOLS_ENABLED 及既有 post/tag vector 開關，使用既有 AI 配額。只回候選，不建立標籤、不更新文章 |
| find_related_posts | cms:read；admin/moderator/editor；postId、limit（預設 3、最大 10） | 最近五年已發布、未來發布時間排除；比較最近 100 篇可讀共同標籤候選，常見共同標籤降低權重。candidateLimitReached 表示候選截斷 |
| preview_post_draft | cms:read；含 contributor；草稿欄位，不含 idempotencyKey | 驗證格式、關聯及圖檔可讀性，回字數、圖片數、缺少分類／首圖／標籤／圖說等提醒；不執行 CMS 寫入 hooks，valid 不保證未來寫入成功 |
| check_editorial_style | cms:read；含 contributor；text、可選 title | 常見錯字、編輯異體字、週／周、全半形、中文標點、日期格式提醒；最多 90 處，omitted 回報其餘數量；不自動改稿 |

editor/contributor 的文章仍限自己建立的內容。contributor 的預檢不能查照片、分類或其他關聯。圖片 SQL 候選會再經 Photo query ACL 篩選；AI 標籤候選進入 Gemini 前也會先篩選。沒有可讀文章與不存在的文章同樣回 NOT_FOUND。

## 富文字與預檢範例

先呼叫 `preview_post_draft`：

```json
{
  "title": "河川復育追蹤",
  "heroImageId": "31",
  "sectionId": "2",
  "tagIds": ["12"],
  "relatedPostIds": ["123"],
  "contentBlocks": [
    {"type":"heading","level":"4","text":"現場觀察"},
    {
      "type":"paragraph",
      "text":"閱讀報告與研究說明。",
      "links":[{"offset":0,"length":4,"url":"https://example.org/report"}],
      "styles":[{"offset":0,"length":4,"style":"ITALIC"}],
      "annotations":[{"offset":5,"length":4,"text":"研究方法與限制的說明。"}]
    },
    {"type":"image","photoId":"31","caption":"河岸現況。攝影／王小明"}
  ],
  "citationsBlocks": [
    {"type":"paragraph","text":"參考資料","links":[{"offset":0,"length":4,"url":"https://example.org/source"}]}
  ]
}
```

確認結果後，以相同內容加上新 `idempotencyKey` 呼叫 `create_post_draft`。既有文章先 `get_post` 讀取最新 version，再用 update_post_draft／update_post；建議工具不會替你套用結果。

文字範圍使用 JavaScript／DraftJS 的 UTF-16 offset、length，不能切斷 emoji 的 surrogate pair。styles 支援 BOLD、ITALIC、UNDERLINE、SUB、SUP。links 與 annotations 的 entity 範圍不可重疊，但可與 styles 重疊。註解目前為純文字，伺服器建立並跳脫 HTML，不接受呼叫端 HTML。連結只接受絕對 HTTP(S) URL，拒絕 credentials、控制字元及可破壞 HTML 屬性的字元。

contentText/contentBlocks、briefText/briefBlocks、citationsText/citationsBlocks 各組互斥。每次傳入會取代整個對應欄位，get_post 仍是純文字及媒體摘要，不能視為可無損回存的富文字匯出。只改分類、標籤或相關文章時，省略內文欄位即可保留既有格式。

文字規則參考 einfo-editor 的 MIT 版本；授權見 [第三方授權](../packages/eic/mcp/third-party/einfo-editor-LICENSE.txt)。檢查會跳過引述、書名及網址；文意、專有名詞與其他需上下文的用字仍由編輯確認。

## 驗證與部署

- 執行 `yarn workspace @mirrormedia/lilith-eic test:mcp`；包含權限拒絕、候選送 AI 前篩選、UTF-16／URL 檢查、DraftJS round trip、真實 CMS converter 及預檢不寫入測試。
- TypeScript 4.x 無法解析目前 SDK 間接依賴的 Zod 4 宣告。本次使用隔離安裝的 TypeScript 5.9.3 驗證 MCP tools 入口及其相依程式；未修改 repo 的 dependency／lockfile。
- 不需 migration 或新 OAuth scopes。部署含本次變更的 CMS 映像後，已有 photo vector／AI feature toggles 決定功能是否可用。GQL 服務不需新增寫入能力。
- 本次未部署，也未執行正式 Google AI／圖庫端到端驗收；隔離 PostgreSQL 測試需另設測試資料庫。
