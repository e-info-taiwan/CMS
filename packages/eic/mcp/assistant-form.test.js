/* eslint-env jest, node */
/* eslint-disable @typescript-eslint/no-var-requires */
const { ContentState, EditorState } = require('draft-js')
const { snapshot, proposal } = require('../lists/views/post/assistant-form')
const field = (value) => ({ kind: 'value', value })
const rich = (text) =>
  field(EditorState.createWithContent(ContentState.createFromText(text)))
const original = [{ id: '1', label: '既有' }]
const form = {
  title: field({ inner: field('草稿標題') }),
  brief: rich('原前言'),
  content: rich('未儲存\n內容'),
  tags: field({ kind: 'many', value: original, initialValue: original }),
  relatedPosts: field({
    kind: 'many',
    value: original,
    initialValue: original,
  }),
}
test('reads the live Draft.js document and applies a summary as an undoable edit', () => {
  expect(snapshot(form)).toEqual({
    title: '草稿標題',
    brief: '原前言',
    content: '未儲存\n內容',
    tagIds: ['1'],
  })
  const change = proposal(form, { kind: 'summary', text: '新摘要' })
  expect(change).toMatchObject({
    path: 'brief',
    before: '原前言',
    after: '新摘要',
  })
  const next = change.next()
  expect(next.getCurrentContent().getPlainText()).toBe('新摘要')
  expect(EditorState.undo(next).getCurrentContent().getPlainText()).toBe(
    '原前言'
  )
  expect(snapshot(form).brief).toBe('原前言')
  expect(proposal(form, { kind: 'answer', text: '說明' })).toBeNull()
})
test.each(['tags', 'related'])(
  'preserves existing %s and adds only selected new choices',
  (kind) => {
    const options = [
      { id: '2', label: '新增' },
      { id: '3', label: '跳過' },
    ]
    const change = proposal(form, { kind, items: original.concat(options) })
    expect(change.options).toEqual(options)
    expect(change.next(['2'])).toMatchObject({
      value: [...original, options[0]],
      initialValue: original,
    })
    expect(original).toHaveLength(1)
  }
)
