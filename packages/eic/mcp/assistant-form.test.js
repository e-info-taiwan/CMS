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

test('previews a hero image without mutating the initial relationship', () => {
  const previous = { id: '5', label: '原照片' }
  const heroImage = field({
    kind: 'one',
    value: previous,
    initialValue: previous,
    id: '123',
  })
  const next = { id: '6', label: '新照片' }
  const diff = proposal({ ...form, heroImage }, { kind: 'hero', items: [next] })
  expect(diff).toMatchObject({
    path: 'heroImage',
    before: '原照片 #5',
    after: '新照片 #6',
  })
  expect(diff.next()).toEqual({
    kind: 'one',
    value: next,
    initialValue: previous,
    id: '123',
  })
  expect(heroImage.value.value).toEqual(previous)
})

test('free text uses the agent without a post; signed previews and Google links stay on compose', () => {
  const { chatRequest } = require('../lists/views/post/assistant-request')
  const instruction = '目前最新已經發表的文章是那篇'
  expect(chatRequest(instruction, [])).toEqual({
    action: 'agent',
    instruction,
    history: [],
  })
  expect(
    chatRequest(
      '用 https://docs.google.com/document/d/example/edit 建立草稿',
      []
    ).action
  ).toBe('compose')
  const ticket = { mac: 'signed' }
  expect(chatRequest('換標題', [], ticket)).toEqual({
    action: 'compose',
    instruction: '換標題',
    ticket,
  })
  const history = [
    { message: 'https://docs.google.com/document/d/example/edit' },
    {
      message: '查圖',
      answer: '找到圖片',
      references: [
        {
          kind: 'photo',
          id: '9',
          label: '原圖',
          url: 'https://example.org/test',
        },
      ],
    },
  ]
  expect(chatRequest('把它設為首圖', history).history).toEqual([
    {
      question: '查圖',
      answer: '找到圖片',
      references: [{ kind: 'photo', id: '9' }],
    },
  ])
})
