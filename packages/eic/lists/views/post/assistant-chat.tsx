import { AssistantMarkdown } from './assistant-markdown'
import { taipeiTime } from '../../../mcp/assistant-time'
import { chatRequest, Turn, readAssistantReply } from './assistant-request'
import { snapshot, FormValues, Suggestion } from './assistant-form'
import type { Reference } from '../../../mcp/agent'
import { AssistantLabel } from './assistant-label'
import { DocsPreview } from './docs-preview'
import type { RichBlock } from '../../../mcp/content'
import React, { useEffect, useRef, useState } from 'react'

import { panelCss } from './assistant-style'

type Preview = {
  ticket: {
    plan: { article: { title: string; briefText: string; contentText: string } }
  }
  source: string
  image?: string
  imageName?: string
  blocks: RichBlock[]
  images: string[]
  warnings: string[]
  ai: boolean
}
type AgentReply = {
  answer?: string
  suggestion?: Suggestion
  references: Reference[]
}
type Reply =
  | AgentReply
  | Preview
  | { authorizationUrl: string }
  | { id: string }
type Payload = Record<string, unknown>
const errors: Record<string, string> = {
  GOOGLE_REQUIRED: '請先使用 Google 登入 CMS。',
  FORBIDDEN: '目前帳號無權執行這項操作。',
  NOT_FOUND: '找不到這筆資料，或你沒有讀取權限。',
  AGENT_LIMIT: '查詢超出單次限制，請減少筆數或分開詢問。',
  INVALID_ARGUMENTS: '無法解析指令或文章過長，請縮小範圍再試。',
  UPSTREAM_ERROR: '模型沒有傳回有效答案，請稍後再試。',
  AGENT_ERROR: '無法取得回答，請確認連線或重新載入文章。',
  ASSISTANT_ERROR: '助手暫時無法完成操作，請稍後重試。',
  BUSY: '上一項操作仍在執行，請稍後再試。',
  FEATURE_DISABLED: '請確認 CMS 已啟用 MCP 寫入、圖片上傳或 AI 編輯功能。',
  DRIVE_CONFIG: '請管理員檢查 Google OAuth 設定。',
  DRIVE_DENIED: '無法讀取來源，請確認登入帳號有權限且可下載檔案。',
  DRIVE_LARGE: '來源檔案太大，請縮小後重試。',
  INVALID_LINK:
    '請貼上一份 Google 文件連結，搭配至多一張 Drive 圖片的分享連結。請勿使用資料夾連結。',
  DOC_IMAGE:
    '有內嵌圖片無法下載或格式不支援。請確認為 5 MB 以內的 JPEG、PNG 或 WebP，再重新預覽。',
  DOC_LIMIT:
    '文件超出格式或容量限制。請分篇匯入，每篇最多 20 張不同的內嵌圖片，合計 16 MB。',
  DOC_REQUIRED: '請提供一份有文字、可下載的 Google Docs 文件連結。',
  DOC_LONG: '文件超過 5 萬字，請先分篇。',
  INVALID_IMAGE: '請使用可下載的 JPEG、PNG 或 WebP 圖檔，大小上限 5 MB。',
  SOURCE_CHANGED: '來源有變動。請取消這份預覽，再貼一次完整指令。',
  INVALID_CONFIRMATION: '預覽失效，請取消並重新送出原始指令。',
  RATE_LIMITED: '操作次數已達上限，請稍後再試。',
}
export function Chat({
  postId,
  values,
  onReview,
  disabled,
  feedback,
  children,
  tools,
  clear,
}: {
  postId?: string
  values?: FormValues
  onReview?: (result: Suggestion) => void
  disabled?: boolean
  feedback?: React.ReactNode
  children?: React.ReactNode
  tools?: React.ReactNode
  clear?: () => void
}) {
  const [text, setText] = useState('')
  const [history, setHistory] = useState<Turn[]>([])
  const [preview, setPreview] = useState<Preview>()
  const [auth, setAuth] = useState<{ url: string; body: Payload }>()
  const [retry, setRetry] = useState<Payload>()
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const bottom = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'nearest' })
  }, [history, preview, busy, error, auth, disabled])
  async function send(body: Payload) {
    const creating = body.action === 'create'
    setRetry(undefined)
    setBusy(
      creating
        ? '正在建立草稿'
        : body.action === 'agent'
        ? '正在查詢與整理回答'
        : '正在讀取來源、整理草稿'
    )
    setError('')
    setAuth(undefined)
    try {
      const response = await fetch('/api/editor-assistant', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept:
            body.action === 'agent'
              ? 'application/x-ndjson'
              : 'application/json',
        },
        body: JSON.stringify({
          ...body,
          postId,
          draft:
            body.action === 'agent' && values ? snapshot(values) : undefined,
        }),
        signal: AbortSignal.timeout(115000),
      })
      const result = await readAssistantReply(response, (step) => {
        if (!step.done) {
          setBusy('正在' + step.label)
          return
        }
        setBusy('正在整理回答')
        setHistory((h) =>
          h.map((turn, i) =>
            i === h.length - 1
              ? { ...turn, steps: [...(turn.steps || []), step] }
              : turn
          )
        )
      })
      if (!response.ok || result.error) {
        if (creating) setRetry(body)
        setError(result.error || 'FAILED')
        return
      }
      const reply: Reply = result
      if ('references' in reply) {
        if (reply.suggestion) onReview?.(reply.suggestion)
        const answer =
          reply.answer ||
          reply.suggestion?.text ||
          reply.suggestion?.items?.map((i) => i.label).join('、')
        setHistory((h) =>
          h.map((turn, i) =>
            i === h.length - 1
              ? {
                  ...turn,
                  answer: reply.suggestion
                    ? '修改建議（尚未套用）' + (answer || '')
                    : answer,
                  references: reply.references,
                }
              : turn
          )
        )
      } else if ('authorizationUrl' in reply)
        setAuth({ url: reply.authorizationUrl, body })
      else if ('id' in reply) {
        setHistory((h) => [
          ...h,
          {
            message: '建立草稿',
            answer: preview?.ticket.plan.article.title,
            id: reply.id,
          },
        ])
        setPreview(undefined)
      } else setPreview(reply)
    } catch {
      if (creating) setRetry(body)
      setError(body.action === 'agent' ? 'AGENT_ERROR' : 'FAILED')
    } finally {
      setBusy('')
      input.current?.focus()
    }
  }
  function submit() {
    const instruction = text.trim()
    if (!instruction || disabled || busy || auth) return
    setHistory((h) => [
      ...h,
      ...(preview
        ? [
            {
              message: '',
              answer: '上一版 · ' + preview.ticket.plan.article.title,
            },
          ]
        : []),
      { message: instruction },
    ])
    setText('')
    setError('')
    clear?.()
    void send(chatRequest(instruction, history, preview?.ticket))
  }
  const article = preview?.ticket.plan.article
  return (
    <>
      <div className="thread" aria-live="polite">
        {!history.length && !children && (
          <div className="welcome">
            <h2>今天想查什麼？</h2>
            <p>可以查文章、找圖片，或貼上 Google Docs 連結建立草稿。</p>
            <div className="actions">
              {[
                '最新發表的文章是哪篇？',
                '最近上傳的十張圖片',
                '我有哪些權限？',
              ].map((q) => (
                <button
                  type="button"
                  key={q}
                  disabled={!!disabled}
                  onClick={() => {
                    setText(q)
                    input.current?.focus()
                  }}
                >
                  {q}
                </button>
              ))}
            </div>
          </div>
        )}
        {history.map((turn, i) => (
          <div key={i}>
            {turn.message && <p className="mine">{turn.message}</p>}
            {!!turn.steps?.length && (
              <details className="agent-steps">
                <summary>
                  {turn.steps.map((s) => s.label).join('、')} · 已完成
                </summary>
                {turn.steps.map((step, index) => (
                  <div key={index}>
                    ✓ {step.label}
                    {step.count !== undefined
                      ? ' · ' + step.count + ' 筆'
                      : ''}{' '}
                    <code>{step.name}</code>
                  </div>
                ))}
              </details>
            )}
            {turn.id ? (
              <p>
                草稿已建立。
                <a href={'/posts/' + turn.id} target="_blank" rel="noreferrer">
                  開啟〈{turn.answer}〉 ↗
                </a>
              </p>
            ) : (
              turn.answer && <AssistantMarkdown text={turn.answer} />
            )}
            {!!turn.references?.length && (
              <ol className="sources">
                {turn.references.map((ref) => (
                  <li key={ref.kind + ref.id}>
                    <a
                      href={
                        '/' +
                        (ref.kind === 'photo'
                          ? 'photos'
                          : ref.kind === 'post'
                          ? 'posts'
                          : 'tags') +
                        '/' +
                        ref.id
                      }
                      target="_blank"
                      rel="noreferrer"
                    >
                      {ref.label} #{ref.id}
                    </a>
                    {ref.method && (
                      <small>
                        {ref.method === 'vector' ? '文章向量相似' : '共同標籤'}
                      </small>
                    )}
                    {ref.date && <small>{taipeiTime(ref.date)}</small>}
                    {ref.url && (
                      <a href={ref.url} target="_blank" rel="noreferrer">
                        查看原圖 ↗
                      </a>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </div>
        ))}
        {feedback}
        {children}
        {preview && article && (
          <section className="draft">
            <small>新草稿預覽 · 來源為 {preview.source}</small>
            <h2>{article.title}</h2>
            {preview.image && (
              <>
                <img src={preview.image} alt={'首圖 ' + preview.imageName} />
                <small>首圖 · {preview.imageName}</small>
              </>
            )}
            {article.briefText && <p>{article.briefText}</p>}
            {preview.warnings?.map((w) => (
              <p key={w} role="alert">
                {w}
              </p>
            ))}
            {!!preview.images?.length && (
              <small>
                建立草稿時會將 {preview.images.length}{' '}
                張內嵌圖片匯入圖庫。請核對圖片位置和圖說。
              </small>
            )}
            <details>
              <summary>查看內文（{article.contentText.length} 字）</summary>
              {preview.blocks ? (
                <DocsPreview blocks={preview.blocks} images={preview.images} />
              ) : (
                <p>{article.contentText}</p>
              )}
            </details>
            <small>
              {preview.ai
                ? '保留文件內文與格式。可調整標題、前言或更換首圖。'
                : '已保留原文，AI 改寫尚未啟用。'}
              確認後會另建草稿，不會發布。
            </small>
            {!auth && (
              <button
                type="button"
                className="primary"
                disabled={!!busy || !!error}
                onClick={() =>
                  send({ action: 'create', ticket: preview.ticket })
                }
              >
                建立草稿
              </button>
            )}{' '}
            <button
              type="button"
              disabled={!!busy}
              onClick={() => {
                setPreview(undefined)
                setAuth(undefined)
                setError('')
                setText(
                  [...history]
                    .reverse()
                    .find((t) => t.message.includes('docs.google.com'))
                    ?.message || ''
                )
              }}
            >
              取消預覽
            </button>
          </section>
        )}
        {auth && (
          <p>
            <small>
              授權範圍包含此帳號可查看及下載的所有 Drive 檔案。啟用 AI
              時，預覽會將文件名稱與文字傳給 Gemini。
              <a href="/privacy" target="_blank" rel="noreferrer">
                隱私權政策
              </a>
            </small>
            <br />
            <a target="_blank" rel="noreferrer" href={auth.url}>
              授權讀取 Google 雲端硬碟 ↗
            </a>
            <br />
            <button type="button" onClick={() => send(auth.body)}>
              已授權，繼續
            </button>{' '}
            <button
              type="button"
              onClick={() => {
                setAuth(undefined)
                setText(String(auth.body.instruction || ''))
              }}
            >
              取消
            </button>
          </p>
        )}
        {busy && <p role="status">{busy}…</p>}
        {error && (
          <p role="alert">
            {errors[error] || '操作未完成，請檢查草稿後再試。'}{' '}
            {retry &&
            !['INVALID_CONFIRMATION', 'SOURCE_CHANGED'].includes(error) ? (
              <button type="button" onClick={() => send(retry)}>
                重試建立草稿
              </button>
            ) : error === 'GOOGLE_REQUIRED' ? (
              <a target="_blank" rel="noreferrer" href="/api/auth/google/start">
                Google 登入
              </a>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setText(history[history.length - 1]?.message || '')
                  setError('')
                }}
              >
                編輯指令
              </button>
            )}
          </p>
        )}
        <div ref={bottom} />
      </div>
      <div className="composer">
        {tools && !preview && !auth && (
          <fieldset className="chat-tools" disabled={!!busy}>
            {tools}
          </fieldset>
        )}
        <div className="prompt">
          <textarea
            ref={input}
            rows={2}
            aria-label="傳訊息給編輯助手"
            maxLength={preview || !postId ? 3000 : 1500}
            placeholder={
              preview ? '想調整哪裡？' : '詢問 CMS、輸入編輯指令或貼上文件連結'
            }
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing &&
                e.keyCode !== 229
              ) {
                e.preventDefault()
                submit()
              }
            }}
          />
          <button
            type="button"
            className="primary"
            aria-label="送出"
            disabled={!text.trim() || !!busy || disabled || !!auth}
            onClick={submit}
          >
            ↑
          </button>
        </div>
        <small>對話、文章及查詢結果會送至 Gemini。請核對內容與圖片授權。</small>
      </div>
    </>
  )
}

export function NewDraftAssistant() {
  const dialog = useRef<HTMLDialogElement>(null)
  if (typeof document === 'undefined') return null
  return (
    <div className="eic-assist">
      <style>{panelCss}</style>
      <button
        type="button"
        className="launch primary"
        aria-haspopup="dialog"
        onClick={() => dialog.current?.showModal()}
      >
        <AssistantLabel />
      </button>
      <dialog ref={dialog} aria-label="編輯助手">
        <header>
          <strong>
            <AssistantLabel />
          </strong>
          <button type="button" onClick={() => dialog.current?.close()}>
            關閉
          </button>
        </header>
        <div className="body">
          <Chat />
        </div>
      </dialog>
    </div>
  )
}
