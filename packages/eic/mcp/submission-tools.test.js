/* eslint-env jest, node */
/* eslint-disable @typescript-eslint/no-var-requires */
jest.mock('../environment-variables', () => ({
  __esModule: true,
  default: {
    featureToggle: { photoVector: true, postVector: true },
    tagEmbedding: { vertex: { model: 'test' } },
    postIdeaSuggestion: { maxDistance: 0.62, candidateLimit: 50 },
  },
}))
jest.mock('../services/photo-phash-duplicates', () => ({
  findExactPHashDuplicatePhotos: jest.fn(),
  findNearPHashDuplicatePhotos: jest.fn(),
}))
jest.mock('../services/photo-similarity', () => ({
  findSimilarPhotos: jest.fn(),
}))
const { executeTool, toolVisible } = require('./tools')
const { richContent, contentBlocks } = require('./content')
const { draftSchemas, postVersion } = require('./drafts')
const { relationshipData } = require('./editorial')
const { editorialStyle } = require('./style')
const {
  findExactPHashDuplicatePhotos,
  findNearPHashDuplicatePhotos,
} = require('../services/photo-phash-duplicates')
const { findSimilarPhotos } = require('../services/photo-similarity')
const { config } = require('./test-helpers')
const identity = {
  user: { id: '1', role: 'editor' },
  scopes: ['cms:read'],
  grantKey: 'test',
}
const call = (name, args, context, who = identity) =>
  executeTool(name, args, context, who, config.secret)
beforeEach(() => jest.clearAllMocks())

test('photo comparison checks source access before SQL services and filters all result groups through ACL', async () => {
  const context = { query: { Photo: { findMany: jest.fn(async () => []) } } }
  await expect(
    call('check_photo_duplicates', { photoId: '9' }, context)
  ).rejects.toThrow('NOT_FOUND')
  expect(findSimilarPhotos).not.toHaveBeenCalled()
  context.query.Photo.findMany
    .mockResolvedValueOnce([{ id: '9', phash: '', hasImageVector: false }])
    .mockResolvedValueOnce([
      {
        id: '3',
        name: 'Visible',
        imageFile: { url: '/3.png' },
        secret: 'hidden',
      },
    ])
  findExactPHashDuplicatePhotos.mockResolvedValue([{ id: 2 }, { id: 3 }])
  findNearPHashDuplicatePhotos.mockResolvedValue([])
  findSimilarPhotos.mockResolvedValue([{ id: 2 }])
  const result = await call('check_photo_duplicates', { photoId: '9' }, context)
  expect(result).toMatchObject({
    status: 'index_incomplete',
    indexReady: { phash: false, vector: false },
    exact: [{ id: '3' }],
    similar: [],
  })
  expect(JSON.stringify(result)).not.toContain('hidden')
})

test('preview validates relations and media without writes; contributor cannot probe related items', async () => {
  const context = {
    session: { itemId: '1', data: identity.user },
    query: { Photo: { findMany: jest.fn(async () => []) } },
    db: { Post: { createOne: jest.fn() } },
  }
  const result = await call(
    'preview_post_draft',
    { title: '河川', contentText: '環境保護' },
    context
  )
  expect(result).toMatchObject({
    valid: true,
    writesPerformed: false,
    characterCount: 4,
  })
  expect(context.db.Post.createOne).not.toHaveBeenCalled()
  await expect(
    call(
      'preview_post_draft',
      { title: '河川', contentBlocks: [{ type: 'image', photoId: '9' }] },
      context
    )
  ).rejects.toThrow('RELATED_ITEM_NOT_FOUND')
  context.query.Photo.findMany.mockClear()
  const contributor = { ...identity, user: { id: '1', role: 'contributor' } }
  await expect(
    call(
      'preview_post_draft',
      { title: '河川', briefBlocks: [{ type: 'image', photoId: '9' }] },
      context,
      contributor
    )
  ).rejects.toThrow('FORBIDDEN')
  expect(context.query.Photo.findMany).not.toHaveBeenCalled()
  expect(toolVisible('match_post_tags', contributor)).toBe(false)
  await expect(
    call('match_post_tags', { postId: '1' }, {}, contributor)
  ).rejects.toThrow('FORBIDDEN')
  await expect(
    call(
      'check_editorial_style',
      { text: '河川' },
      {},
      { ...identity, scopes: [] }
    )
  ).rejects.toThrow('FORBIDDEN')
})

test('tag matching normalizes spelling, reports bounded scan pagination and enforces post ownership', async () => {
  const tags = Array.from({ length: 1001 }, (_, i) => ({
    id: String(i + 1),
    name: i === 0 ? '台灣' : `標籤${i}`,
    isFeatured: false,
  }))
  const context = {
    query: {
      Post: {
        findMany: jest.fn(async () => [
          {
            id: '1',
            title: '臺灣',
            content: { blocks: [{ text: '臺灣水資源' }] },
          },
        ]),
      },
      Tag: { findMany: jest.fn(async () => tags) },
    },
  }
  const result = await call('match_post_tags', { postId: '1' }, context)
  expect(result).toMatchObject({
    items: [{ id: '1', occurrences: 2 }],
    applied: false,
    scannedTags: 1000,
    nextAfterTagId: '1000',
  })
  expect(context.query.Post.findMany.mock.calls[0][0].where.AND).toContainEqual(
    { createdBy: { id: { equals: '1' } } }
  )
  context.query.Post.findMany.mockResolvedValue([])
  await expect(
    call('match_post_tags', { postId: '99' }, context)
  ).rejects.toThrow('NOT_FOUND')
  expect(context.query.Tag.findMany).toHaveBeenCalledTimes(1)
})

test('related recommendations restrict published candidates by owner and rank distinctive shared tags', async () => {
  const common = { id: '1', name: '環境' },
    specific = { id: '2', name: '河川' }
  const findMany = jest
    .fn()
    .mockResolvedValueOnce([{ id: '1', tags: [common, specific] }])
    .mockResolvedValueOnce([
      { id: '2', title: 'A', publishTime: '2026-01-02', tags: [common] },
      {
        id: '3',
        title: 'B',
        publishTime: '2026-01-01',
        tags: [common, specific],
      },
    ])
  const result = await call(
    'find_related_posts',
    { postId: '1', limit: 1 },
    { query: { Post: { findMany } } }
  )
  expect(result.items[0].id).toBe('3')
  expect(findMany.mock.calls[1][0].where.AND).toContainEqual({
    createdBy: { id: { equals: '1' } },
  })
  expect(findMany.mock.calls[1][0].where.AND[1].state).toEqual({
    equals: 'published',
  })
})

test('related connections enforce owner checks and participate in optimistic versions', async () => {
  const findMany = jest.fn(async () => [])
  const context = {
    session: { itemId: '1', data: identity.user },
    query: { Post: { findMany } },
  }
  await expect(
    relationshipData(context, { relatedPostIds: ['2'] }, false)
  ).rejects.toThrow('RELATED_ITEM_NOT_FOUND')
  expect(findMany.mock.calls[0][0].where.createdBy).toEqual({
    id: { equals: '1' },
  })
  findMany.mockResolvedValue([{ id: '2' }])
  expect(
    await relationshipData(context, { relatedPostIds: ['2'] }, false)
  ).toEqual({ relatedPosts: { set: [{ id: '2' }] } })
  expect(postVersion({ id: '1', relatedPosts: [{ id: '2' }] })).not.toBe(
    postVersion({ id: '1', relatedPosts: [] })
  )
})

test('rich content survives the actual DraftJS converter, escapes notes and pads images', async () => {
  const blocks = contentBlocks.parse([
    { type: 'heading', level: '4', text: 'Heading' },
    {
      type: 'paragraph',
      text: 'Link note PM2.5',
      links: [{ offset: 0, length: 4, url: 'https://example.org/' }],
      annotations: [
        { offset: 5, length: 4, text: '<img src=x onerror=alert(1)>' },
      ],
      styles: [
        { offset: 0, length: 4, style: 'ITALIC' },
        { offset: 12, length: 3, style: 'SUB' },
      ],
    },
    { type: 'image', photoId: '1', caption: 'Caption\nCredit' },
    { type: 'image', photoId: '1', caption: 'Second' },
  ])
  // PM2.5 starts at 10; digits begin at 12 and end at 15.
  const context = {
    query: {
      Photo: {
        findMany: jest.fn(async () => [
          { id: '1', name: 'Photo', imageFile: { url: '/photo.jpg' } },
        ]),
      },
    },
  }
  const raw = await richContent(context, blocks)
  expect(raw.blocks.map((b) => b.type)).toEqual([
    'header-four',
    'unstyled',
    'atomic',
    'unstyled',
    'atomic',
    'unstyled',
  ])
  const note = Object.values(raw.entityMap).find((e) => e.type === 'ANNOTATION')
  expect(note.data.bodyHTML).not.toContain('<img')
  expect(note.data.bodyHTML).toContain('&lt;img')
  expect(raw.entityMap['2'].data.captionRichText.blocks).toHaveLength(2)
  const { convertFromRaw, convertToRaw } = require('draft-js')
  expect(convertToRaw(convertFromRaw(raw)).blocks[1].inlineStyleRanges).toEqual(
    expect.arrayContaining([{ offset: 0, length: 4, style: 'ITALIC' }])
  )
  const { customFields } = require('@mirrormedia/lilith-core')
  const api = customFields.draftConverter.convertToApiData(raw).toJS()
  expect(JSON.stringify(api)).toContain('https://example.org/')
})

test('rich input rejects unsafe URLs, overlapping entities, invalid UTF-16 offsets and conflicting field representations', () => {
  for (const url of [
    'javascript:alert(1)',
    'https://a/"><svg/onload=alert(1)>',
    'https://user:pass@example.org',
    '//example.org',
  ]) {
    expect(
      contentBlocks.safeParse([
        {
          type: 'paragraph',
          text: 'link',
          links: [{ offset: 0, length: 4, url }],
        },
      ]).success
    ).toBe(false)
  }
  expect(
    contentBlocks.safeParse([
      {
        type: 'paragraph',
        text: '😀a',
        styles: [{ offset: 1, length: 1, style: 'BOLD' }],
      },
    ]).success
  ).toBe(false)
  expect(
    contentBlocks.safeParse([
      {
        type: 'paragraph',
        text: 'abc',
        links: [{ offset: 0, length: 2, url: 'https://example.org' }],
        annotations: [{ offset: 1, length: 2, text: 'Note' }],
      },
    ]).success
  ).toBe(false)
  expect(
    draftSchemas.create_post_draft.safeParse({
      title: 'A',
      briefText: 'B',
      briefBlocks: [],
      idempotencyKey: 'create-post-0001',
    }).success
  ).toBe(false)
})

test('style checks preserve quotes and URLs, return stable UTF-16 positions and do not rewrite input', () => {
  const text = '臺灣「臺灣」 https://example.org/臺灣 再接再勵 ＡＢＣ'
  const result = editorialStyle('', text)
  expect(result.changed).toBe(false)
  expect(result.findings.filter((f) => f.original === '臺')).toHaveLength(1)
  expect(result.findings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ original: '再接再勵', suggestion: '再接再厲' }),
    ])
  )
  for (const finding of result.findings)
    expect(text.slice(finding.offset, finding.offset + finding.length)).toBe(
      finding.original
    )
})

test.each([true, false])(
  'stored document vectors fill missing recommendations with ACL checks (has tags %s)',
  async (hasTags) => {
    const tags = hasTags ? [{ id: '7', name: '能源' }] : []
    const findMany = jest.fn().mockResolvedValueOnce([{ id: '1', tags }])
    if (hasTags)
      findMany.mockResolvedValueOnce([{ id: '2', title: '共同標籤', tags }])
    const visible = [
      { id: '4', title: '第四篇' },
      { id: '2', title: '第二篇' },
      { id: '3', title: '第三篇' },
    ]
    findMany.mockResolvedValueOnce(visible)
    const sql = jest.fn(async () =>
      [1, 2, 9, 3, 4].map((postId) => ({
        postId,
        distance: 0.22,
        sourcePreview: 'private',
      }))
    )
    const result = await call(
      'find_related_posts',
      { postId: '1', limit: 3 },
      { query: { Post: { findMany } }, prisma: { $queryRawUnsafe: sql } }
    )
    expect(sql.mock.calls[0][1]).toBe(1)
    expect(sql.mock.calls[0][9]).toBe(1)
    expect(findMany.mock.calls.at(-1)[0].where.AND).toMatchObject([
      { createdBy: { id: { equals: '1' } } },
      { state: { equals: 'published' }, id: { not: { equals: '1' } } },
      { id: { in: hasTags ? ['9', '3', '4'] : ['2', '9', '3', '4'] } },
    ])
    expect(result.items.map((i) => i.id)).toEqual(['2', '3', '4'])
    expect(result.items.map((i) => i.method)).toEqual([
      hasTags ? 'tags' : 'vector',
      'vector',
      'vector',
    ])
    expect(JSON.stringify(result)).not.toContain('private')
  }
)
