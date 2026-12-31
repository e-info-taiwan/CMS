import React, { useState } from 'react'

type FileInfo = {
  id: string
  name: string
  kind: 'folder' | 'sheet' | 'doc' | 'text' | 'image' | 'file'
  resourceKey?: string
  modifiedTime?: string
}
type Listing = { items: FileInfo[]; next?: string; incomplete?: boolean }
type Preview = {
  item: FileInfo
  image?: string
  text?: string
  truncated?: boolean
  external?: boolean
  sheetId?: number
  range?: string
  rows?: string[][]
  sheets?: { title: string; sheetId: number }[]
}
type Params = Record<string, unknown>
const names = {
  folder: '資料夾',
  doc: '文件',
  sheet: '試算表',
  text: '文字',
  image: '圖片',
  file: '檔案',
}
const messages: Record<string, string> = {
  DRIVE_CONFIG: '請管理員檢查 Google OAuth 設定。',
  DRIVE_DENIED: '無法讀取。請確認帳號有檔案權限，且 CMS 已啟用 Google API。',
  DRIVE_RANGE:
    '請檢查工作表範圍，例如 A1:F20。一次最多 100 列、26 欄，資料過多時請縮小範圍。',
  DRIVE_LARGE: '檔案太大，請至 Google 雲端硬碟開啟。',
  GOOGLE_REQUIRED: '請重新使用 Google 登入 CMS。',
  FORBIDDEN: '目前沒有這篇文章的助手權限。',
  RATE_LIMITED: '操作過於頻繁，請稍後重試。',
  INVALID_ARGUMENTS: '請檢查檔案連結或儲存格範圍。',
}
async function api<T>(postId: string, query: Params): Promise<T> {
  const r = await fetch('/api/editor-assistant', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ postId, action: 'drive', query }),
    signal: AbortSignal.timeout(50000),
  })
  const data = await r.json()
  if (!r.ok) throw Error(data.error)
  return data
}
function linkQuery(input: string): Params {
  const url = new URL(input)
  if (
    url.protocol !== 'https:' ||
    !['docs.google.com', 'drive.google.com'].includes(url.hostname)
  )
    throw Error('INVALID_ARGUMENTS')
  const id =
    url.pathname.match(/\/(?:d|folders)\/([\w-]+)/)?.[1] ||
    url.searchParams.get('id')
  if (!id) throw Error('INVALID_ARGUMENTS')
  const gid =
    url.searchParams.get('gid') ||
    new URLSearchParams(url.hash.slice(1)).get('gid')
  return url.pathname.includes('/folders/')
    ? { op: 'list', parent: id }
    : {
        op: 'read',
        id,
        sheetId: gid ? Number(gid) : undefined,
        resourceKey: url.searchParams.get('resourcekey') || undefined,
      }
}
function DriveTable({ rows, range }: { rows: string[][]; range: string }) {
  const start = Number(range.match(/\d+/)?.[0])
  const first = range.split(/\d/)[0]
  const offset = [...first].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0)
  const letter = (n: number): string =>
    n
      ? letter(Math.floor((n - 1) / 26)) +
        String.fromCharCode(65 + ((n - 1) % 26))
      : ''
  const columns = Array.from(
    { length: Math.max(...rows.map((row) => row.length)) },
    (_, i) => letter(offset + i)
  )
  return (
    <div className="sheet" tabIndex={0}>
      <table aria-label={range}>
        <thead>
          <tr>
            <th />
            {columns.map((c) => (
              <th key={c}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>
              <th>{start + i}</th>
              {columns.map((c, j) => (
                <td key={c}>{row[j]}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
export function DrivePanel({ postId }: { postId: string }) {
  const [opened, setOpened] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [auth, setAuth] = useState('')
  const [q, setQ] = useState('')
  const [listing, setListing] = useState<Listing>()
  const [last, setLast] = useState<Params>({ op: 'list' })
  const [preview, setPreview] = useState<Preview>()
  const [range, setRange] = useState('')
  async function load(params: Params) {
    if (busy) return
    setError('')
    setBusy(true)
    try {
      if (params.op === 'disconnect') {
        await api(postId, params)
        setListing(undefined)
        setPreview(undefined)
        setQ('')
        setLast({ op: 'list' })
        setOpened(false)
        return
      }
      if (params.op === 'read') {
        const p = await api<Preview>(postId, params)
        setPreview(p)
        setRange(p.range || '')
      } else {
        const page = await api<Listing>(postId, params)
        setListing(page)
        setLast(params)
        setPreview(undefined)
      }
      setAuth('')
    } catch (e) {
      const code = e instanceof Error ? e.message : ''
      if (code === 'DRIVE_CONNECT') {
        setPreview(undefined)
        setListing(undefined)
        setAuth('')
        try {
          setAuth((await api<{ url: string }>(postId, { op: 'connect' })).url)
        } catch {
          setError(messages.DRIVE_CONFIG)
        }
      } else {
        if (
          [
            'GOOGLE_REQUIRED',
            'FORBIDDEN',
            'NOT_FOUND',
            'DRIVE_DENIED',
          ].includes(code)
        ) {
          setPreview(undefined)
          setListing(undefined)
        }
        setError(messages[code] || '讀取失敗，請稍後重試。')
      }
    } finally {
      setBusy(false)
    }
  }
  function search() {
    const input = q.trim()
    try {
      void load(
        /^https?:/i.test(input) ? linkQuery(input) : { op: 'list', q: input }
      )
    } catch {
      setError(messages.INVALID_ARGUMENTS)
    }
  }
  function read(file: FileInfo, sheetId?: number, range?: string) {
    void load(
      file.kind === 'folder'
        ? { op: 'list', parent: file.id }
        : {
            op: 'read',
            id: file.id,
            resourceKey: file.resourceKey,
            sheetId,
            range,
          }
    )
  }
  if (!opened)
    return (
      <button
        type="button"
        onClick={() => {
          setOpened(true)
          void load({ op: 'list' })
        }}
      >
        開啟 Google 雲端硬碟
      </button>
    )
  return (
    <fieldset className="drive" disabled={busy}>
      <legend>Google 雲端硬碟</legend>
      <div className="actions">
        <button
          type="button"
          onClick={() => {
            setOpened(false)
            setPreview(undefined)
            setListing(undefined)
            setAuth('')
            setQ('')
            setLast({ op: 'list' })
          }}
        >
          收合檔案
        </button>
        {!auth && !busy && (
          <button type="button" onClick={() => void load({ op: 'disconnect' })}>
            中斷連線
          </button>
        )}
      </div>
      <small>僅供閱讀。檔案內容不會自動送給 AI 或寫入文章。</small>
      {busy && <p role="status">正在讀取…</p>}
      {error && <p role="alert">{error}</p>}
      {auth ? (
        <>
          <p>
            請用 CMS
            登入帳號授權檢視及下載可存取的雲端硬碟檔案。授權後回到此處重新整理。
            <a href="/privacy" target="_blank" rel="noreferrer">
              隱私權政策
            </a>
          </p>
          <a href={auth} target="_blank" rel="noopener noreferrer">
            前往 Google 授權
          </a>{' '}
          <button type="button" onClick={() => void load({ op: 'list' })}>
            重新整理
          </button>
        </>
      ) : preview ? (
        <div>
          <button
            type="button"
            onClick={() => {
              setPreview(undefined)
              setError('')
            }}
          >
            返回清單
          </button>
          <h3>{preview.item.name}</h3>
          <a
            href={
              'https://drive.google.com/open?' +
              new URLSearchParams({
                id: preview.item.id,
                ...(preview.item.resourceKey
                  ? { resourcekey: preview.item.resourceKey }
                  : {}),
              })
            }
            target="_blank"
            rel="noopener noreferrer"
          >
            在 Google 開啟原檔
          </a>
          {preview.image && (
            <img
              style={{
                display: 'block',
                width: '100%',
                height: 'auto',
                marginTop: 12,
              }}
              src={preview.image}
              alt={preview.item.name}
            />
          )}
          {preview.external && <p>此格式或權限不支援內嵌預覽，請開啟原檔。</p>}
          {preview.sheets && (
            <>
              <label>
                工作表
                <select
                  value={preview.sheetId}
                  onChange={(e) => read(preview.item, Number(e.target.value))}
                >
                  {preview.sheets.map((s) => (
                    <option key={s.sheetId} value={s.sheetId}>
                      {s.title}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                儲存格範圍
                <input
                  type="text"
                  placeholder="A1:F20"
                  value={range}
                  maxLength={21}
                  onChange={(e) => setRange(e.target.value)}
                />
              </label>
              <button
                type="button"
                onClick={() =>
                  read(preview.item, preview.sheetId, range.trim() || undefined)
                }
              >
                讀取範圍
              </button>
              <small>目前顯示 {preview.range}，一次最多 100 列、26 欄。</small>
              {preview.rows?.length && preview.range ? (
                <DriveTable rows={preview.rows} range={preview.range} />
              ) : (
                <p>此範圍沒有資料。</p>
              )}
            </>
          )}
          {preview.text !== undefined && (
            <>
              <div tabIndex={0} className="doc">
                {preview.text || '沒有文字內容'}
              </div>
              {preview.truncated && (
                <small>僅顯示前 10 萬字，全文請開啟原檔。</small>
              )}
            </>
          )}
        </div>
      ) : (
        <>
          <label>
            搜尋檔名或貼上 Google 連結
            <input
              type="text"
              value={q}
              maxLength={2048}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  search()
                }
              }}
            />
          </label>
          <div className="actions">
            <button type="button" onClick={search}>
              搜尋或開啟
            </button>
            <button
              type="button"
              onClick={() => {
                setQ('')
                void load({ op: 'list' })
              }}
            >
              最近修改
            </button>
          </div>
          {listing && (
            <>
              {!!last.parent && <small>資料夾內容</small>}
              {listing.incomplete && (
                <small>部分共用雲端硬碟未列入搜尋。</small>
              )}
              {!listing.items.length && <p>沒有找到檔案。</p>}
              {listing.items.map((file) => (
                <button
                  type="button"
                  className="file"
                  key={file.id}
                  onClick={() => read(file)}
                >
                  {file.name}
                  <small>
                    {names[file.kind]} ·{' '}
                    {file.modifiedTime &&
                      new Date(file.modifiedTime).toLocaleDateString('zh-TW')}
                  </small>
                </button>
              ))}
              {listing.next && (
                <button
                  type="button"
                  onClick={() =>
                    void load({ ...last, pageToken: listing.next })
                  }
                >
                  下一頁
                </button>
              )}
            </>
          )}
        </>
      )}
    </fieldset>
  )
}
