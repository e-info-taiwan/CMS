import { AssistantLabel } from './assistant-label'
import { Chat } from './assistant-chat'
import React, { useRef, useState } from 'react'
import { gql, useQuery } from '@keystone-6/core/admin-ui/apollo'
import { FormValues, proposal, snapshot, Suggestion } from './assistant-form'
import { DrivePanel } from './drive-panel'
import { panelCss } from './assistant-style'

const enabled = gql`
  query EditorAssistantEnabled {
    mcpEnabled
  }
`
type Props = {
  item: { id: string; updatedAt: string | null }
  values: FormValues
  modes: Record<string, string>
  dirty: boolean
  saving: boolean
  change: (path: string, value: unknown) => void
}
type Access = {
  tags: boolean
  related: boolean
  ai: boolean
  publish: boolean
  state: string
}
type Confirmation = {
  operation: 'publish_post' | 'schedule_post'
  ticket: string
  title: string
  postId: string
  publishTime?: string
  state: string
}
const errors: Record<string, string> = {
  GOOGLE_REQUIRED: '請先完成 Google 驗證，再開啟助手。',
  FORBIDDEN: '你的角色目前無權執行此操作。',
  NOT_FOUND: '找不到文章，或你沒有這篇文章的操作權限。',
  FEATURE_DISABLED: '此功能尚未啟用，請聯絡管理員。',
  INVALID_ARGUMENTS: '請檢查指令或文章長度，內文最多 10 萬字。',
  RATE_LIMITED: '操作次數已達上限，請稍後再試。',
  BUSY: '上一個操作仍在處理，請稍後再試。',
  EMPTY_ARTICLE: '請先輸入文章內容。',
  INVALID_CONFIRMATION: '確認已逾時或已使用，請重新核對。',
  INVALID_POST_STATE: '目前文章狀態無法發布或排程。',
  VERSION_CONFLICT: '已儲存版本有變動。請保留本機修改，重新載入後再核對。',
  PUBLISH_TIME_MUST_BE_FUTURE: '請選擇未來的時間。',
  WRITE_TIMEOUT_RETRY_SAME_KEY: '尚未確認寫入結果，請先檢查文章狀態。',
}
const labels = {
  tags: '建議標籤',
  related: '推薦相關文章',
  summary: '產生摘要',
}
const states: Record<string, string> = {
  draft: '草稿',
  scheduled: '已排程',
  published: '已發布',
}
const changed = '表單已變動，請重新取得建議。'
async function request<T>(
  postId: string,
  body: Record<string, unknown>
): Promise<T> {
  const response = await fetch('/api/editor-assistant', {
    signal: AbortSignal.timeout(115000),
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ postId, ...body }),
  })
  const result = await response.json()
  if (!response.ok)
    throw Error(errors[result.error] || '操作未完成，請稍後再試。')
  return result
}

export function EditorAssistant(props: Props) {
  const { data } = useQuery(enabled)
  if (!data?.mcpEnabled || !props.item?.id || typeof document === 'undefined')
    return null
  return <Panel key={props.item.id} {...props} />
}

function Panel({ item, values, modes, dirty, saving, change }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [access, setAccess] = useState<Access>()
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const [when, setWhen] = useState('')
  const [confirmation, setConfirmation] = useState<Confirmation>()
  const [review, setReview] = useState<{
    source: FormValues
    result: Suggestion
  }>()
  const [selected, setSelected] = useState<string[]>([])
  const latest = useRef(values)
  latest.current = values
  const postId = item.id
  const draftTitle =
    values.title?.kind === 'value' ? values.title.value.inner.value : ''
  const blocked = dirty || saving || modes.title !== 'edit'
  const status = () => request<Access>(postId, { action: 'status' })
  async function perform(label: string, fn: () => Promise<void>) {
    if (busy) return
    setBusy(label)
    setError('')
    setNotice('')
    try {
      await fn()
    } catch (e) {
      setError(
        e instanceof Error &&
          !(
            e instanceof TypeError ||
            e instanceof SyntaxError ||
            e instanceof DOMException
          )
          ? e.message
          : '連線中斷，請檢查文章狀態再重試。'
      )
    } finally {
      setBusy('')
    }
  }
  function open() {
    dialog.current?.showModal()
    void perform('正在確認權限', async () => {
      try {
        setAccess(await status())
      } catch (e) {
        setAccess(undefined)
        throw e
      }
    })
  }
  function suggest(kind: keyof typeof labels) {
    void perform('正在取得建議', async () => {
      setReview(undefined)
      const result = await request<Suggestion>(postId, {
        action: 'suggest',
        kind,
        draft: snapshot(values),
      })
      if (latest.current !== values) throw Error(changed)
      setSelected(proposal(values, result)?.options.map((x) => x.id) || [])
      setReview({ source: values, result })
    })
  }
  const result = review?.result
  const diff =
    review && review.source === values ? proposal(values, review.result) : null
  function apply() {
    if (!diff || !result) return
    void perform('正在核對權限', async () => {
      const current = await status()
      if (
        !current[
          result.kind === 'tags'
            ? 'tags'
            : result.kind === 'related'
            ? 'related'
            : 'ai'
        ] ||
        modes[diff.path] !== 'edit'
      )
        throw Error(errors.FORBIDDEN)
      if (latest.current !== values) throw Error(changed)
      change(diff.path, diff.next(selected))
      setReview(undefined)
      setNotice('已套用到表單，請按「Save changes」儲存。')
    })
  }
  function prepare(schedule: boolean) {
    void perform('正在核對版本', async () => {
      if (blocked) throw Error('請先儲存表單。')
      if (schedule && !(Date.parse(when) > Date.now()))
        throw Error(errors.PUBLISH_TIME_MUST_BE_FUTURE)
      const preview = await request<Confirmation>(postId, {
        action: 'prepare',
        operation: schedule ? 'schedule_post' : 'publish_post',
        updatedAt: item.updatedAt,
        publishTime: schedule ? new Date(when).toISOString() : undefined,
      })
      if (latest.current !== values) throw Error(changed)
      setConfirmation(preview)
    })
  }
  function confirm() {
    if (!confirmation || blocked) return
    void perform('正在送出', async () => {
      try {
        await request(postId, {
          action: 'confirm',
          ticket: confirmation.ticket,
        })
        if (dialog.current?.open && latest.current === values)
          window.location.reload()
        else setNotice('已完成，請保留本機修改並重新載入。')
      } finally {
        setConfirmation(undefined)
      }
    })
  }
  const relation = result?.kind === 'tags' || result?.kind === 'related'
  const action = confirmation?.operation === 'schedule_post' ? '排程' : '發布'
  return (
    <div className="eic-assist">
      <style>{panelCss}</style>
      <button
        type="button"
        className="launch primary"
        onClick={open}
        aria-haspopup="dialog"
      >
        <AssistantLabel />
      </button>
      <dialog
        ref={dialog}
        aria-labelledby="assistant-label"
        onCancel={(event) => {
          if (busy) event.preventDefault()
        }}
        onClose={() => {
          setConfirmation(undefined)
        }}
      >
        <header>
          <strong id="assistant-label">
            {confirmation ? '確認' + action : <AssistantLabel />}
          </strong>
          <button
            type="button"
            disabled={!!busy}
            onClick={() => dialog.current?.close()}
            aria-label="關閉助手"
          >
            關閉
          </button>
        </header>
        <div className="body">
          <small>
            文章 #{postId} ·{' '}
            {dirty ? '尚未儲存' : states[access?.state || ''] || '目前文章'}
          </small>
          <h2>{confirmation?.title || draftTitle || '未命名文章'}</h2>
          {(!access || confirmation) && error && (
            <p role="alert">
              {error}{' '}
              {error === errors.GOOGLE_REQUIRED && (
                <a
                  href="/api/auth/google/start"
                  target="_blank"
                  rel="noreferrer"
                >
                  以 Google 登入
                </a>
              )}
            </p>
          )}
          {(!access || confirmation) && (
            <div role="status">{busy ? busy + '…' : notice}</div>
          )}
          {confirmation ? (
            <section>
              <p>
                確認後將
                {confirmation.publishTime
                  ? '於 ' +
                    new Date(confirmation.publishTime).toLocaleString('zh-TW', {
                      timeZoneName: 'short',
                    }) +
                    ' 發布'
                  : '立即公開'}
                這篇文章。
                {confirmation.state === 'scheduled' ? '原排程將被取代。' : ''}
              </p>
              <p>只會使用已儲存的版本。請在兩分鐘內確認。</p>
              <button
                type="button"
                disabled={!!busy}
                onClick={() => setConfirmation(undefined)}
              >
                返回
              </button>{' '}
              <button
                type="button"
                className="primary"
                disabled={blocked || !!busy}
                onClick={confirm}
              >
                確認{action}
              </button>
            </section>
          ) : (
            access && (
              <>
                <Chat
                  postId={postId}
                  feedback={
                    <>
                      {error && <p role="alert">{error}</p>}
                      <div role="status">{busy ? busy + '…' : notice}</div>
                    </>
                  }
                  disabled={!!busy || saving}
                  clear={() => {
                    setReview(undefined)
                    setError('')
                    setNotice('')
                  }}
                  values={values}
                  onReview={(result) => {
                    if (latest.current !== values) {
                      setError(changed)
                      return
                    }
                    setSelected(
                      proposal(values, result)?.options.map((x) => x.id) || []
                    )
                    setReview({ source: values, result })
                  }}
                  tools={
                    <>
                      <div className="actions">
                        {(['tags', 'related', 'summary'] as const).map((k) => (
                          <button
                            type="button"
                            key={k}
                            disabled={!access[k === 'summary' ? 'ai' : k]}
                            onClick={() => suggest(k)}
                          >
                            {labels[k]}
                          </button>
                        ))}
                      </div>
                      <details className="extras">
                        <summary>瀏覽雲端硬碟與文章操作</summary>
                        <DrivePanel postId={postId} />
                        {access.publish && (
                          <fieldset disabled={blocked || !!busy}>
                            <legend>發布與排程</legend>
                            {blocked ? (
                              <p>
                                {modes.title !== 'edit'
                                  ? '文章目前為唯讀，無法發布或排程。'
                                  : '先關閉助手並儲存所有修改，才能發布或排程。'}
                              </p>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  onClick={() => prepare(false)}
                                >
                                  立即發布…
                                </button>
                                <label>
                                  排程時間（
                                  {
                                    Intl.DateTimeFormat().resolvedOptions()
                                      .timeZone
                                  }
                                  ）
                                  <input
                                    type="datetime-local"
                                    value={when}
                                    onChange={(e) => setWhen(e.target.value)}
                                  />
                                </label>
                                <button
                                  type="button"
                                  disabled={!when}
                                  onClick={() => prepare(true)}
                                >
                                  設定排程…
                                </button>
                              </>
                            )}
                          </fieldset>
                        )}
                      </details>
                    </>
                  }
                >
                  {review && (
                    <section aria-live="polite">
                      {review.source !== values ? (
                        <p>{changed}</p>
                      ) : result?.kind === 'answer' ? (
                        <p>{result.text}</p>
                      ) : (
                        diff && (
                          <>
                            <h3>
                              {result?.kind === 'title'
                                ? '標題'
                                : result?.kind === 'summary'
                                ? '前言'
                                : result?.kind === 'tags'
                                ? '標籤'
                                : result?.kind === 'hero'
                                ? '首圖'
                                : '相關文章'}
                            </h3>
                            <small>目前內容</small>
                            <p className="before">
                              {diff.before || '尚無內容'}
                            </p>
                            {relation ? (
                              <>
                                <small>勾選要新增的項目，保留原有項目</small>
                                {diff.options.map((x) => (
                                  <label key={x.id} className="choice">
                                    <input
                                      type="checkbox"
                                      checked={selected.includes(x.id)}
                                      onChange={(e) =>
                                        setSelected(
                                          e.target.checked
                                            ? [...selected, x.id]
                                            : selected.filter(
                                                (id) => id !== x.id
                                              )
                                        )
                                      }
                                    />
                                    {x.label}
                                  </label>
                                ))}
                                {!diff.options.length && (
                                  <p>
                                    {result?.kind === 'related' &&
                                    !snapshot(values).tagIds.length
                                      ? '請先在表單加入標籤，再推薦相關文章。'
                                      : '目前沒有其他可加入的項目。'}
                                  </p>
                                )}
                                {!!result?.newTags?.length && (
                                  <p>
                                    尚未建檔，僅供參考：
                                    {result.newTags.join('、')}
                                  </p>
                                )}
                              </>
                            ) : (
                              <>
                                <small>
                                  套用後
                                  {result?.kind === 'summary'
                                    ? '（將以純文字取代整段前言與格式）'
                                    : ''}
                                </small>
                                <p className="after">{diff.after}</p>
                              </>
                            )}
                            <button
                              type="button"
                              className="primary"
                              disabled={
                                !!busy ||
                                saving ||
                                modes[diff.path] !== 'edit' ||
                                (relation
                                  ? !selected.length
                                  : diff.before === diff.after)
                              }
                              onClick={apply}
                            >
                              套用
                            </button>
                          </>
                        )
                      )}{' '}
                      <button
                        type="button"
                        disabled={!!busy}
                        onClick={() => setReview(undefined)}
                      >
                        捨棄
                      </button>
                    </section>
                  )}
                </Chat>{' '}
              </>
            )
          )}
        </div>
      </dialog>
    </div>
  )
}
