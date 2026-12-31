import { escapeHtml } from './crypto'

const clients = {
  chatgpt: 'ChatGPT',
  claude: 'Claude',
  other: '其他 AI',
}

function screenshot(file: string, description: string) {
  return `<a href="/mcp-connections/guide/${file}.png" target="_blank" rel="noopener"><img loading="lazy" src="/mcp-connections/guide/${file}.png" alt="${description}（開新分頁放大）"></a>`
}

export function connectionGuide(resource: string, selection: unknown) {
  const url = escapeHtml(resource)
  const client =
    selection === 'claude' || selection === 'other' ? selection : 'chatgpt'
  const links = Object.entries(clients)
    .map(
      ([key, label]) =>
        `<a href="/mcp-connections?guide=${key}#guide"${
          key === client ? ' aria-current="page"' : ''
        }>${label}</a>`
    )
    .join('')
  const steps = {
    chatgpt: `
      <li><strong>新增 MCP 伺服器</strong>
      <p>在 ChatGPT 開啟「設定」→「外掛程式」→「新增」→「新增 MCP 伺服器」。名稱可自訂，例如 <code>eic</code>。選擇「可串流 HTTP」，在 URL 貼上本頁的 MCP 網址。</p>
      ${screenshot(
        'chatgpt-add',
        'ChatGPT 新增伺服器的名稱、類型與 URL 欄位'
      )}</li>
      <li><strong>驗證連線</strong>
      <p>切換到「MCP」分頁，找到剛新增的名稱，按「驗證」。</p>
      ${screenshot('chatgpt-auth', 'MCP 清單右側的驗證按鈕')}</li>`,
    claude: `
      <li><strong>新增自訂連接器</strong>
      <p>在 Claude 開啟 Plugins → Add → Add custom connector。</p>
      ${screenshot('claude-add', 'Claude 的 Add custom connector 選單')}</li>
      <li><strong>填入伺服器網址</strong>
      <p>將本頁的 MCP 網址貼到 Server URL，確認網址後按 Continue。</p>
      ${screenshot('claude-url', 'Server URL 欄位與 Continue 按鈕')}</li>
      <li><strong>為連接器命名</strong>
      <p>例如 <code>EIC CMS</code>。確認登入方式為 OAuth，按 Add。</p>
      ${screenshot('claude-name', 'Claude 連接器的名稱與 OAuth 設定')}</li>`,
    other: `<li><strong>向你的 AI 助手詢問設定方式</strong>
      <p>複製這段話，確認工具是否支援自訂遠端 MCP 伺服器與 OAuth。</p>
      <blockquote>我想要裝自訂的 MCP 伺服器，網址是 ${url}，請教我如何設定。</blockquote></li>`,
  }
  return `<style>
    #guide{overflow-wrap:anywhere;scroll-margin-top:1rem}
    #guide h2{font-size:1.35rem;margin:0;color:#125643}
    #guide nav{display:flex;gap:6px;border-bottom:1px solid #cadbd3}
    #guide nav a{padding:10px 3%;color:#225748;text-decoration:none}
    #guide nav a:hover{text-decoration:underline}
    #guide [aria-current]{border-bottom:3px solid #126650;font-weight:bold}
    #guide ol{padding-left:1.6em}
    #guide li{margin:1.6em 0}
    #guide li::marker{color:#126650;font-weight:bold}
    #guide p{margin:.5em 0 1em}
    #guide img{display:block;width:100%;height:auto;border:1px solid #dce3df;border-radius:8px}
    #guide blockquote,#guide .url{margin:12px 0;padding:12px 16px;background:#eff7f3;border-left:3px solid #126650;user-select:all}
    #guide small{display:block;color:#486157;margin-bottom:1em}
  </style>
  <section id="guide">
    <h2>第一次連線到 e-info CMS</h2>
    <p>把 CMS 加入常用的 AI 工具，就能在對話中查詢文章或建立草稿。請複製下方的 MCP 網址。</p>
    <div class="url"><code>${url}</code></div>
    <small>截圖以測試站為例，設定時請使用上方網址。點選圖片可放大。</small>
    <nav aria-label="選擇 AI 工具">${links}</nav>
    <ol>${steps[client]}
      <li><strong>允許連線</strong>
      <p>在彈出的「連接 EIC CMS」視窗，確認應用程式、登入帳號與要求的權限，再按「允許連線」。實際可用的功能依你的 CMS 角色而定。</p></li>
      <li><strong>回到 ${clients[client]} 試試看</strong>
      <p>用剛才設定的名稱呼叫工具，例如先查詢文章。</p>
      <blockquote>請用 ${
        client === 'chatgpt' ? 'eic' : 'EIC CMS'
      } MCP 告訴我目前最新已發布的文章是哪一篇。</blockquote>
      <p>有建稿權限時，也可以提供 AI 能讀取的稿件，請它「用 ${
        client === 'chatgpt' ? 'eic' : 'EIC CMS'
      } MCP 把這篇文章建立為草稿，不要發布或排程」。請回到 CMS 核對內容與狀態。</p></li>
    </ol>
    <a href="/mcp-connections">重新整理連線狀態</a>
  </section>`
}
