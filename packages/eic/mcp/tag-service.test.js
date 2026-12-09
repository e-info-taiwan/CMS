/* eslint-env jest, node */
/* eslint-disable @typescript-eslint/no-var-requires */
const mockGenerate = jest.fn()
jest.mock('@google/genai', () => ({
  GoogleGenAI: jest.fn(() => ({ models: { generateContent: mockGenerate } })),
}))
jest.mock('../environment-variables', () => ({
  __esModule: true,
  default: {
    featureToggle: { postVector: true, tagVector: true },
    ai: { gemini: { apiKey: 'test-only', model: 'test' } },
  },
}))
jest.mock('../services/tag-embedding', () => ({
  tagEmbeddingService: {
    generateVertexEmbedding: jest.fn(async () => [0.1]),
    findSimilarTags: jest.fn(async () => [
      { id: 1, name: 'PRIVATE tag', isFeatured: false },
      { id: 2, name: 'Visible tag', isFeatured: true },
    ]),
  },
}))
const {
  suggestAndApplyPostTags,
} = require('../services/ai-post-tags-suggestion')
const { postTagAccess } = require('./advanced-tools')

test('real tag service filters raw candidates before Gemini and never reads post body through Prisma in MCP', async () => {
  mockGenerate
    .mockResolvedValueOnce({
      text: JSON.stringify({ tags: ['環境'], possibleTypos: [] }),
    })
    .mockResolvedValueOnce({
      text: JSON.stringify({ existingTagIds: ['1', '2'], newTags: [] }),
    })
  const context = {
    session: { itemId: '1', data: { role: 'editor' } },
    prisma: {
      Post: {
        findUnique: jest.fn(async (args) => {
          expect(args.select.content).toBeUndefined()
          return { id: 9, createdById: 1 }
        }),
      },
      Tag: {
        findMany: jest.fn(async () => [
          { id: 1, name: 'PRIVATE tag', isFeatured: true },
        ]),
        findUnique: jest.fn(async () => null),
      },
    },
    query: {
      Post: {
        findMany: jest.fn(async () => [
          {
            id: '9',
            content: { blocks: [{ text: 'Visible story' }] },
            tags: [],
          },
        ]),
      },
      Tag: {
        findMany: jest.fn(async () => [
          { id: '2', name: 'Visible tag', isFeatured: true },
        ]),
      },
    },
  }
  const access = postTagAccess(
    context,
    { user: { id: '1', role: 'editor' } },
    '9'
  )
  const result = await suggestAndApplyPostTags(context, '9', access)
  expect(mockGenerate).toHaveBeenCalledTimes(2)
  for (const [request] of mockGenerate.mock.calls) {
    expect(request.contents).toContain('Visible story')
    expect(request.contents).not.toContain('PRIVATE')
  }
  expect(result.candidates).toHaveLength(1)
  expect(result.candidates[0].existingTag.id).toBe('2')
})
