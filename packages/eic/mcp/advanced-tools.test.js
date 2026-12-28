/* eslint-env jest, node */
/* eslint-disable @typescript-eslint/no-var-requires */
jest.mock('../environment-variables', () => ({
  __esModule: true,
  default: {
    featureToggle: {
      tagVector: true,
      postVector: true,
      postIdeaSuggestions: true,
    },
    tagEmbedding: { similarityCheck: { enabled: true } },
  },
}))
jest.mock('../services/tag-similarity-check', () => ({
  checkTagNameSimilarity: jest.fn(),
}))
jest.mock('../services/post-title-similarity', () => ({
  findSimilarRssArticlesByPostTitle: jest.fn(),
}))
jest.mock('../services/post-idea-suggestion', () => ({
  suggestPostIdea: jest.fn(),
}))
jest.mock('../services/ai-post-tags-suggestion', () => ({
  suggestAndApplyPostTags: jest.fn(),
}))
const { executeAi, ideaAccess } = require('./advanced-tools')
const { executeTool, toolVisible, scopesFor } = require('./tools')
const { checkTagNameSimilarity } = require('../services/tag-similarity-check')
const {
  findSimilarRssArticlesByPostTitle,
} = require('../services/post-title-similarity')
const { suggestPostIdea } = require('../services/post-idea-suggestion')
const env = require('../environment-variables').default
const { config, MemoryStore } = require('./test-helpers')
const identity = {
  user: { id: '1', role: 'editor' },
  scopes: ['cms:read', 'cms:ai'],
  grantKey: 'grant:test',
  clientId: 'test',
}
beforeEach(() => jest.clearAllMocks())

test('post tag suggestions fail closed before AI and expose only ACL-visible candidates without applying changes', async () => {
  const {
    suggestAndApplyPostTags,
  } = require('../services/ai-post-tags-suggestion')
  const { postTagAccess } = require('./advanced-tools')
  const context = {
    query: {
      Post: { findMany: jest.fn(async () => []) },
      Tag: {
        findMany: jest.fn(async () => [
          { id: '2', name: 'Visible', isFeatured: true },
        ]),
      },
    },
  }
  await expect(
    executeAi('suggest_post_tags', { postId: '9' }, context, identity)
  ).rejects.toThrow('NOT_FOUND')
  expect(suggestAndApplyPostTags).not.toHaveBeenCalled()
  context.query.Post.findMany.mockResolvedValue([
    { id: '9', content: { blocks: [{ text: 'Allowed content' }] }, tags: [] },
  ])
  suggestAndApplyPostTags.mockImplementation(async (_context, _id, access) => {
    expect((await access.readPost()).content.blocks[0].text).toBe(
      'Allowed content'
    )
    expect(
      await access.filterTags([
        { id: 1, name: 'Hidden' },
        { id: 2, name: 'Stale' },
      ])
    ).toEqual([{ id: 2, name: 'Visible', isFeatured: true }])
    return {
      targetCount: 8,
      possibleTypos: [],
      candidates: [
        {
          kind: 'existing',
          suggestedName: 'Hidden',
          existingTag: { id: '1', name: 'Hidden' },
        },
        {
          kind: 'existing',
          suggestedName: 'Stale',
          existingTag: { id: '2', name: 'Stale' },
        },
        { kind: 'new', suggestedName: 'New suggestion' },
      ],
    }
  })
  const result = await executeAi(
    'suggest_post_tags',
    { postId: '9' },
    context,
    identity
  )
  expect(result.applied).toBe(false)
  expect(result.candidates).toHaveLength(2)
  expect(JSON.stringify(result)).not.toContain('Hidden')
  expect(JSON.stringify(result)).not.toContain('Stale')
  expect(context.query.Post.findMany.mock.calls[0][0].where.AND).toContainEqual(
    { createdBy: { id: { equals: '1' } } }
  )
  expect(scopesFor('suggest_post_tags')).toEqual(['cms:read', 'cms:ai'])
  expect(
    toolVisible(
      'suggest_post_tags',
      { ...identity, scopes: ['cms:read'] },
      { config: { ...config, aiEnabled: true } }
    )
  ).toBe(false)
  expect(await postTagAccess(context, identity, '9').filterTags([])).toEqual([])
})

test('tag similarity re-reads candidates through ACL and does not return hidden candidates or service fields', async () => {
  checkTagNameSimilarity.mockResolvedValue({
    enabled: true,
    distanceThreshold: 0.2,
    similarTags: [
      { id: 1, name: 'hidden', distance: 0.1 },
      { id: 2, name: 'stale', distance: 0.12, embedding: [1] },
    ],
  })
  const context = {
    query: {
      Tag: { findMany: jest.fn(async () => [{ id: '2', name: 'Visible' }]) },
    },
  }
  expect(
    await executeAi('check_tag_similarity', { name: 'test' }, context, identity)
  ).toEqual({
    enabled: true,
    distanceThreshold: 0.2,
    items: [{ id: '2', name: 'Visible', distance: 0.12 }],
  })
})

test('RSS comparison checks post visibility before invoking existing service', async () => {
  const context = { query: { Post: { findMany: jest.fn(async () => []) } } }
  await expect(
    executeAi('find_similar_rss_articles', { postId: '9' }, context, identity)
  ).rejects.toThrow('NOT_FOUND')
  expect(findSimilarRssArticlesByPostTitle).not.toHaveBeenCalled()
  expect(context.query.Post.findMany.mock.calls[0][0].where.AND).toContainEqual(
    { createdBy: { id: { equals: '1' } } }
  )
  context.query.Post.findMany.mockResolvedValue([{ id: '9', title: 'visible' }])
  findSimilarRssArticlesByPostTitle.mockResolvedValue([{ id: 1 }, { id: 2 }])
  context.query.RssArticle = {
    findMany: jest.fn(async () => [
      {
        id: '2',
        title: 'Title',
        source: 'Media',
        link: 'javascript:alert(1)',
        publishedAt: null,
      },
    ]),
  }
  const result = await executeAi(
    'find_similar_rss_articles',
    { postId: '9' },
    context,
    identity
  )
  expect(result.items).toHaveLength(1)
  expect(result.items[0].link).toBeNull()
})

test('idea adapter applies owner and ACL before analysis and maps dates/relationship filters correctly', async () => {
  const context = {
    query: {
      Post: {
        findMany: jest.fn(async () => [
          { id: '3', publishTime: '2026-01-01T00:00:00Z' },
        ]),
      },
    },
  }
  const access = ideaAccess(context, identity)
  expect(access.ownerId).toBe(1)
  const posts = await access.readPosts({
    where: { section: { slug: { equals: 'news' } } },
    take: 500,
  })
  expect(posts[0].publishTime.toISOString()).toBe('2026-01-01T00:00:00.000Z')
  expect(context.query.Post.findMany.mock.calls[0][0]).toMatchObject({
    take: 200,
    where: {
      AND: [
        { section: { is: { slug: { equals: 'news' } } } },
        { createdBy: { id: { equals: '1' } } },
      ],
    },
  })
  const contributor = ideaAccess(context, {
    ...identity,
    user: { id: '1', role: 'contributor' },
  })
  await contributor.readPosts({ where: {} })
  expect(context.query.Post.findMany.mock.calls[1][0].query).not.toContain(
    'tags'
  )
})

test('idea tool returns actionable keyword selection and analysis, excludes internal debug', async () => {
  suggestPostIdea.mockImplementation(
    async (_context, _input, keywords, _structured, _mode, access) => {
      expect(access.ownerId).toBe(1)
      return {
        structured: { normalizedTitle: 'Topic' },
        keywordOptions: [{ value: 'water' }],
        needsKeywordSelection: !keywords,
        weakMatch: false,
        analysis: keywords ? { overallAssessment: 'Assessment' } : null,
        searchMode: 'expanded',
        results: [],
        debug: { secret: 'must not escape' },
      }
    }
  )
  const result = await executeAi(
    'suggest_post_idea',
    { input: 'water topic', selectedKeywords: ['water'] },
    {},
    identity
  )
  expect(result.needsKeywordSelection).toBe(false)
  expect(result.analysis.overallAssessment).toBe('Assessment')
  expect(result.debug).toBeUndefined()
})

test('tool listing and direct calls both enforce scopes, roles and server feature flags', async () => {
  const runtime = {
    config: { ...config, aiEnabled: true, writeEnabled: true },
    store: new MemoryStore(),
    draftRunner: jest.fn(),
  }
  expect(toolVisible('suggest_post_idea', identity, runtime)).toBe(true)
  expect(toolVisible('create_post_draft', identity, runtime)).toBe(false)
  expect(scopesFor('update_post_draft')).toEqual(['cms:read', 'cms:write'])
  await expect(
    executeTool(
      'create_post_draft',
      { title: 'Draft', idempotencyKey: 'unique-request-01' },
      {},
      identity,
      config.secret,
      runtime
    )
  ).rejects.toThrow('FORBIDDEN')
  await expect(
    executeTool(
      'check_tag_similarity',
      { name: 'test' },
      {},
      { ...identity, user: { id: '1', role: 'contributor' } },
      config.secret,
      runtime
    )
  ).rejects.toThrow('FORBIDDEN')
  env.featureToggle.tagVector = false
  try {
    expect(toolVisible('check_tag_similarity', identity, runtime)).toBe(false)
    await expect(
      executeTool(
        'check_tag_similarity',
        { name: 'test' },
        {},
        identity,
        config.secret,
        runtime
      )
    ).rejects.toThrow('FEATURE_DISABLED')
  } finally {
    env.featureToggle.tagVector = true
  }
})

test('AI budget and cross-request lease block work before expensive service calls', async () => {
  const store = new MemoryStore(),
    runtime = { config: { ...config, aiEnabled: true }, store }
  store.rate = jest.fn(async () => false)
  await expect(
    executeTool(
      'check_tag_similarity',
      { name: 'test' },
      {},
      identity,
      config.secret,
      runtime
    )
  ).rejects.toThrow('RATE_LIMITED')
  expect(checkTagNameSimilarity).not.toHaveBeenCalled()
  store.rate.mockResolvedValue(true)
  store.reserve = jest.fn(async () => false)
  await expect(
    executeTool(
      'check_tag_similarity',
      { name: 'test' },
      {},
      identity,
      config.secret,
      runtime
    )
  ).rejects.toThrow('BUSY')
  expect(checkTagNameSimilarity).not.toHaveBeenCalled()
})

test('only the internal runtime can supply unsaved text and tag selection', async () => {
  const {
    suggestAndApplyPostTags,
  } = require('../services/ai-post-tags-suggestion')
  const context = {
    query: {
      Post: {
        findMany: jest.fn(async () => [{ id: '9', content: null, tags: [] }]),
      },
    },
  }
  const editorDraft = {
    title: 'Title',
    brief: 'Brief',
    content: 'Fresh text',
    tagIds: ['15'],
  }
  const runtime = {
    config: { ...config, aiEnabled: true },
    store: new MemoryStore(),
    editorDraft,
  }
  const run = (args) =>
    executeTool(
      'suggest_post_tags',
      args,
      context,
      identity,
      config.secret,
      runtime
    )
  await expect(run({ postId: '9', editorDraft })).rejects.toThrow(
    'INVALID_ARGUMENTS'
  )
  suggestAndApplyPostTags.mockImplementationOnce(
    async (_context, _id, access) => {
      expect(await access.readPost()).toEqual({
        content: { blocks: [{ text: 'Fresh text' }] },
        tags: [{ id: 15 }],
      })
      return { targetCount: 5, possibleTypos: [], candidates: [] }
    }
  )
  await expect(run({ postId: '9' })).resolves.toMatchObject({ applied: false })
  expect(scopesFor('assist_post')).toEqual(['cms:read', 'cms:ai'])
})
