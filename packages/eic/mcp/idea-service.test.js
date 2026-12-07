/* eslint-env jest, node */
/* eslint-disable @typescript-eslint/no-var-requires */
const mockGenerate = jest.fn(async () => ({
  text: JSON.stringify({
    overallAssessment: 'Only visible sources',
    coveredAngles: [],
    keyActors: [],
    underexploredAngles: [],
  }),
}))
jest.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = { generateContent: mockGenerate }
  },
}))
jest.mock('../services/tag-embedding', () => ({
  tagEmbeddingService: {
    generateVertexEmbedding: jest.fn(async () => [0.1, 0.2]),
  },
  toVectorLiteral: () => '[0.1,0.2]',
}))
jest.mock('../environment-variables', () => ({
  __esModule: true,
  default: {
    featureToggle: { postVector: true },
    ai: { gemini: { apiKey: 'test-only', model: 'test' } },
    tagEmbedding: { vertex: { model: 'test' } },
    postIdeaSuggestion: {
      maxDistance: 0.62,
      candidateLimit: 50,
      strongDistance: 0.45,
      maxResults: 30,
      lexicalLimit: 80,
    },
  },
}))
const { suggestPostIdea } = require('../services/post-idea-suggestion')
const { ideaAccess } = require('./advanced-tools')

test('real idea service filters hidden vector candidates before passing any article to Gemini', async () => {
  const context = {
    session: { itemId: '1', data: { role: 'editor' } },
    prisma: {
      Post: {
        findMany: jest.fn(() => {
          throw Error('Must use ACL adapter')
        }),
      },
      $queryRawUnsafe: jest.fn(async (sql, ...args) => {
        expect(sql).toContain('owner_post."createdBy" = $9')
        expect(args[8]).toBe(1)
        // Also simulate a stale candidate from before an ownership change.
        return [
          { postId: 1, sourcePreview: 'visible source', distance: 0.1 },
          { postId: 2, sourcePreview: 'SECRET hidden source', distance: 0.05 },
        ]
      }),
    },
    query: {
      Post: {
        findMany: jest.fn(async (args) => {
          expect(args.where.AND[1]).toEqual({
            createdBy: { id: { equals: '1' } },
          })
          return [
            {
              id: '1',
              title: '塑膠袋回收',
              subtitle: '',
              state: 'draft',
              publishTime: '2026-01-01T00:00:00Z',
              contentPreview: 'visible source',
              section: null,
              categories: [],
              tags: [],
            },
          ]
        }),
      },
    },
  }
  const identity = { user: { id: '1', role: 'editor' } }
  const structured = {
    normalizedTitle: '塑膠袋回收',
    summary: 'Summary',
    coreKeywords: ['塑膠袋'],
    keywords: ['回收'],
    entities: [],
    locations: [],
    timeScope: '',
    sectionHints: [],
    tagHints: [],
  }
  const result = await suggestPostIdea(
    context,
    '塑膠袋回收',
    ['回收'],
    structured,
    'expanded',
    ideaAccess(context, identity)
  )
  expect(result.results.map((row) => row.post.id)).toEqual(['1'])
  expect(mockGenerate).toHaveBeenCalledTimes(1)
  expect(mockGenerate.mock.calls[0][0].contents).toContain('visible source')
  expect(mockGenerate.mock.calls[0][0].contents).not.toContain('SECRET')
  expect(context.prisma.Post.findMany).not.toHaveBeenCalled()
})
