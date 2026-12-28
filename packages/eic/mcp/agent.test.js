/* eslint-env jest, node */
/* eslint-disable @typescript-eslint/no-var-requires */
jest.mock('../environment-variables', () => ({
  __esModule: true,
  default: {
    ai: { gemini: { apiKey: 'test-key', model: 'gemini-2.5-flash' } },
  },
}))
const { askAgent, agentRequest } = require('./agent')

test('the installed Gemini SDK sends MCP function declarations and receives a tool result through its HTTP transport', async () => {
  const original = global.fetch
  const requests = []
  const photo = { id: '19', name: '河川', url: 'https://example.org/river.png' }
  const access = {
    available: () => true,
    run: jest.fn(async () => ({ items: [photo] })),
  }
  global.fetch = jest.fn(async (_, init) => {
    requests.push(JSON.parse(init.body))
    const part =
      requests.length === 1
        ? { functionCall: { name: 'search_photos', args: { pageSize: 1 } } }
        : { text: '河川' }
    return Response.json({
      candidates: [
        { content: { role: 'model', parts: [part] }, finishReason: 'STOP' },
      ],
    })
  })
  try {
    const answer = await askAgent(
      agentRequest.parse({ action: 'agent', instruction: '最新的一張圖' }),
      access,
      async () => access
    )
    expect(answer).toMatchObject({
      answer: '河川',
      references: [{ kind: 'photo', id: '19', label: '河川', url: photo.url }],
    })
    const declarations = requests[0].tools[0].functionDeclarations
    const search = declarations.find((t) => t.name === 'search_posts')
    expect(search.parametersJsonSchema.properties.order.enum).toContain(
      'publishTime_desc'
    )
    expect(
      requests[1].contents[2].parts[0].functionResponse.response.items
    ).toEqual([photo])
    expect(access.run).toHaveBeenCalledWith('search_photos', { pageSize: 1 })
  } finally {
    global.fetch = original
  }
})
