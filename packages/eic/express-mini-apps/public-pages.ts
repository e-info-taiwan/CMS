import type { Express } from 'express'

// Static, first-party content only. Never interpolate request or account data.
const navigation = [
  ['/about', '應用程式首頁'],
  ['/privacy', '隱私權政策'],
  ['/terms', '服務條款'],
] as const

const contact = `<p>如有使用或資料處理問題，請聯絡所屬編輯部的 CMS 管理員，或使用 Google 授權畫面列出的支援信箱。請提供帳號與相關文章或圖片編號，請勿提供密碼或授權碼。</p>`

const pages = {
  '/about': `
    <h1>e-info CMS</h1>
    <p class="lead">環境資訊中心的編輯團隊在這裡整理採訪素材、撰寫稿件，並協作審稿與發布。</p>
    <a class="action" href="/signin">登入編輯後台 <span aria-hidden="true">→</span></a>
    <h2>從 Google 文件到文章草稿</h2>
    <ol>
      <li><strong>登入後台</strong>使用編輯部已開通的 Google 帳號登入。只有需要讀取雲端檔案時，才需另外授權 Google Drive。</li>
      <li><strong>選擇素材</strong>在編輯助手貼上 Google 文件連結，可另附 Drive 圖片作為首圖。也可以瀏覽資料夾、搜尋檔名或查看 Google 試算表。</li>
      <li><strong>確認草稿</strong>預覽內文、圖片位置與圖說。啟用 AI 時，Gemini 可依文件建議標題和前言。按下「建立草稿」後才會匯入文章和圖片。發布與排程另需權限和確認。</li>
    </ol>
    <h2>為什麼需要唯讀權限？</h2>
    <p>為了讓你直接貼上連結或搜尋素材，助手會要求查看及下載該帳號可存取的所有 Google Drive 檔案。這項授權不限於貼上的文件，無法修改或刪除雲端原檔。你可以不授權，繼續使用一般編輯功能。</p>
    <p>連線前請先閱讀<a href="/privacy">隱私權政策</a>與<a href="/terms">服務條款</a>。</p>`,
  '/privacy': `
    <h1>隱私權政策</h1>
    <p class="lead">本政策說明環境資訊中心的 e-info CMS 如何處理編輯帳號、Google 雲端素材和 AI 助手使用資料。</p>
    <h2>登入與身分確認</h2>
    <p>Google 登入會要求基本個人資料、電子郵件地址及帳號識別資訊，用於確認身分、比對 CMS 帳號及建立登入工作階段。可執行的操作依 CMS 角色決定。登入本身不授予 Drive 存取權。</p>
    <h2>Google Drive 資料的讀取與使用</h2>
    <p>另行授權後，CMS 可查看及下載同一 Google 帳號有權讀取的所有 Drive 檔案（drive.readonly），包含他人分享的檔案。這項權限不允許改寫、刪除原檔或變更分享設定。</p>
    <p>助手依你的操作向 Google 查詢檔名、識別碼、類型與資料夾等資訊，讀取文件文字、格式、連結、圖說、圖片或試算表儲存格，以提供搜尋、預覽和匯入功能。單純瀏覽檔案不會自動把內容交給 AI。</p>
    <h2>AI 處理與資料分享</h2>
    <p>啟用 AI 匯入時，在產生預覽階段，CMS 就會將指令、文件名稱與文字傳給 Google Gemini，供擬定標題與前言。取消預覽無法撤回已送出的資料。一般助手對話也可能傳送最近的對話、目前稿件和工具查詢結果給 Gemini，以回應你的要求。</p>
    <p>確認建稿後，文章與圖片副本會存入 CMS 資料庫及雲端儲存服務，供有權限的人員編輯與審閱。圖庫檔案可能透過公開網址存取，發布後讀者也能看到刊出內容。原檔的分享限制不會自動套用到副本。</p>
    <p>我們使用及轉移 Google API 資料的方式遵循<a href="https://developers.google.com/terms/api-services-user-data-policy">Google API 服務使用者資料政策</a>，包括有限使用（Limited Use）規定。這些資料用於提供編輯功能，不用於廣告或販售。</p>
    <h2>資料保護、保留與刪除</h2>
    <p>CMS 將 Drive 存取權杖加密保存於伺服器，與帳號和工作階段綁定，連線有效期最多一小時。到期後不能再用該連線讀取檔案。編輯助手的對話暫存在目前頁面。</p>
    <p>帳號與操作紀錄依權限管理、安全稽核及法令需要保留。匯入的草稿、圖庫檔案和已刊文章依編輯與典藏需要保存，不會因原檔刪除或中斷連線而自動移除。</p>
    <p>你可以在助手的 Google 雲端硬碟面板按「中斷連線」，或前往<a href="https://myaccount.google.com/connections">Google 帳戶的第三方連線</a>撤銷授權。若要查詢、更正、停止使用或刪除已保存的資料，請提出申請，管理員會核對身分、資料範圍與保留需求後回覆處理結果。</p>
    <h2>聯絡方式</h2>${contact}`,
  '/terms': `
    <h1>服務條款</h1>
    <p class="lead">e-info CMS 供環境資訊中心授權的編輯與協作者使用。使用前請閱讀本條款及<a href="/privacy">隱私權政策</a>。</p>
    <h2>帳號與權限</h2>
    <p>請使用本人帳號，妥善保管登入資訊。不得借用他人帳號、分享授權憑證、繞過權限或擷取工作範圍以外的資料。發現帳號異常或資料外洩時，請立即通知管理員。</p>
    <h2>素材使用與保密</h2>
    <p>能開啟 Google 文件不代表已取得轉載、改作、交由 AI 處理或公開發表的許可。匯入前請確認著作權、肖像權、個資與消息來源保護要求，保留必要的署名和授權資訊。</p>
    <p>請勿將機密採訪資料、未經同意的個人資料或足以辨識受保護消息來源的內容交給助手。圖庫圖片可能有公開網址，建稿前請確認圖片適合上傳。</p>
    <h2>編輯責任</h2>
    <p>文件轉換可能改變排版或圖說位置，AI 建議也可能有誤。請比對原稿，核對事實、引述、標題、連結及圖文授權。建立草稿後仍須依編輯部流程審稿，並由有權限的人員確認發布或排程。</p>
    <h2>中斷服務與停止使用</h2>
    <p>系統維護、第三方服務中斷或授權到期可能影響功能。請保留原始素材並定期儲存稿件。職務異動、帳號安全風險或違反使用規範時，管理員可調整或停用存取權。停止使用時可依隱私權政策解除 Google 連線。</p>
    <h2>聯絡方式</h2>${contact}`,
}

const styles = `
  *{box-sizing:border-box}
  body{margin:0;background:#fafaf6;color:#20332f;font:1rem/1.9 system-ui,sans-serif;overflow-wrap:anywhere}
  a{color:#086451;text-underline-offset:.25em}
  a:hover{text-decoration-thickness:2px}
  header,footer{background:#123f38;color:white}
  nav,main,footer div{width:min(100% - 40px,940px);margin:auto}
  nav,footer div{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;padding:20px 0}
  nav a,footer a{color:inherit;text-decoration:none}
  nav a:hover,footer a:hover,[aria-current]{text-decoration:underline;text-decoration-color:#eac66c;text-underline-offset:7px}
  nav div{display:flex;gap:clamp(12px,3vw,32px);flex-wrap:wrap;font-size:.94rem}
  .brand{font-size:1.25rem;font-weight:750;letter-spacing:.04em}
  main{max-width:720px;padding:clamp(40px,7vw,86px) 0}
  .label{color:#086451;font-weight:700;letter-spacing:.1em}
  .label:before{content:"";display:inline-block;width:32px;border-top:4px solid #ce952d;vertical-align:middle;margin-right:12px}
  h1,h2{line-height:1.35;color:#123f38}
  h1{font-size:clamp(2.25rem,6vw,3.6rem);margin:14px 0}
  h2{font-size:1.4rem;margin:2em 0 .6em;border-top:1px solid #cbd8cf;padding-top:1.1em}
  p{margin:.8em 0}
  .lead{font-size:1.18rem;color:#425e55}
  .action{display:inline-block;background:#086451;color:white;padding:10px 20px;border-radius:6px;text-decoration:none;margin-top:8px}
  .action:hover{background:#123f38}
  .action span{margin-left:12px}
  ol{padding-left:1.6em}
  li{padding-left:8px;margin:1.2em 0}
  li::marker,strong{color:#086451;font-weight:bold}
  strong{display:block;font-size:1.08rem}
  footer{font-size:.94rem}
`

export function registerPublicPages(app: Express) {
  for (const [path, title] of navigation) {
    const links = navigation
      .map(
        ([href, label]) =>
          `<a href="${href}"${
            href === path ? ' aria-current="page"' : ''
          }>${label}</a>`
      )
      .join('')
    const html = `<!doctype html>
<html lang="zh-Hant-TW">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}｜e-info CMS 環境資訊中心</title>
  <style>${styles}</style>
</head>
<body>
  <header><nav aria-label="網站導覽"><a class="brand" href="/about">環境資訊中心</a><div>${links}</div></nav></header>
  <main><div class="label">e-info CMS · 編輯平台</div>${pages[path]}</main>
  <footer><div><a href="https://www.e-info.org.tw/">環境資訊中心官網 ↗</a><a href="/signin">登入編輯後台 →</a></div></footer>
</body>
</html>`
    app.get(path, (_req, res) => {
      res
        .set({
          'Content-Security-Policy':
            "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
        })
        .type('html')
        .send(html)
    })
  }
}
