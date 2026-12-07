/* eslint-disable @typescript-eslint/no-var-requires */
/* eslint-env jest, node */
const { executeTool } = require('./tools')
const { config } = require('./test-helpers')
const identity = {
  user: { id: '1', name: 'Editor', role: 'editor' },
  scopes: ['cms:read'],
  grantKey: 'grant:a',
}

test('get_post returns schedule status only after verifying article access and never exposes the scheduling identity', async () => {
  const { MemoryStore } = require('./test-helpers')
  const store = new MemoryStore()
  await store.put(
    'post-schedule:1',
    'post_schedule',
    {
      userId: '1',
      email: 'private@example.org',
      clientId: 'private-client',
      status: 'blocked',
      publishTime: '2099-01-01T00:00:00Z',
    },
    new Date('2099-01-02T00:00:00Z')
  )
  const context = {
    query: {
      Post: {
        findMany: jest.fn(async () => [
          { id: '1', state: 'scheduled', publishTime: '2099-01-01T00:00:00Z' },
        ]),
      },
    },
  }
  const result = await executeTool(
    'get_post',
    { postId: '1' },
    context,
    identity,
    config.secret,
    { config, store }
  )
  expect(result.publicationSchedule).toEqual({
    status: 'blocked',
    publishTime: '2099-01-01T00:00:00Z',
  })
  expect(JSON.stringify(result)).not.toContain('private')
  context.query.Post.findMany.mockResolvedValue([])
  await expect(
    executeTool('get_post', { postId: '1' }, context, identity, config.secret, {
      config,
      store,
    })
  ).rejects.toThrow('NOT_FOUND')
})

test('Post queries have explicit owner policy independent of body.query; output has an allowlist', async () => {
  const findMany = jest.fn(async () => [
    {
      id: '3',
      title: 'Title',
      state: 'draft',
      brief: { blocks: [{ text: 'Summary' }] },
      password: 'must not appear',
    },
  ])
  const context = {
    req: { body: { query: 'mutation malicious' } },
    query: { Post: { findMany } },
  }
  const result = await executeTool(
    'search_posts',
    {},
    context,
    identity,
    config.secret
  )
  expect(findMany.mock.calls[0][0].where.AND).toContainEqual({
    createdBy: { id: { equals: '1' } },
  })
  expect(JSON.stringify(result)).not.toContain('password')
  expect(result.items[0].summary).toBe('Summary')
})

test('get_post uses filtered findMany, missing and unauthorized share NOT_FOUND', async () => {
  const context = { query: { Post: { findMany: jest.fn(async () => []) } } }
  await expect(
    executeTool('get_post', { postId: '2' }, context, identity, config.secret)
  ).rejects.toThrow('NOT_FOUND')
  expect(context.query.Post.findMany.mock.calls[0][0].where.AND).toContainEqual(
    { createdBy: { id: { equals: '1' } } }
  )
})

test('large articles are paginated, cursor is user/grant/content bound', async () => {
  const context = {
    query: {
      Post: {
        findMany: jest.fn(async () => [
          {
            id: '1',
            title: 'A',
            content: { blocks: [{ text: 'x'.repeat(20000) }] },
          },
        ]),
      },
    },
  }
  const first = await executeTool(
    'get_post',
    { postId: '1' },
    context,
    identity,
    config.secret
  )
  expect(first.contentText).toHaveLength(8000)
  expect(first.truncated).toBe(true)
  const second = await executeTool(
    'get_post',
    { postId: '1', cursor: first.nextCursor },
    context,
    identity,
    config.secret
  )
  expect(second.contentText).toHaveLength(8000)
  await expect(
    executeTool(
      'get_post',
      { postId: '1', cursor: first.nextCursor },
      context,
      { ...identity, grantKey: 'grant:other' },
      config.secret
    )
  ).rejects.toThrow('INVALID_CURSOR')
})

test('unknown fields, writes, contributor tag access, and missing scopes are rejected', async () => {
  await expect(
    executeTool(
      'search_posts',
      { query: 'select *' },
      {},
      identity,
      config.secret
    )
  ).rejects.toThrow('INVALID_ARGUMENTS')
  await expect(
    executeTool('delete_post', {}, {}, identity, config.secret)
  ).rejects.toThrow('UNKNOWN_TOOL')
  await expect(
    executeTool(
      'search_tags',
      {},
      {},
      { ...identity, user: { ...identity.user, role: 'contributor' } },
      config.secret
    )
  ).rejects.toThrow('FORBIDDEN')
  await expect(
    executeTool(
      'get_current_user',
      {},
      {},
      { ...identity, scopes: [] },
      config.secret
    )
  ).rejects.toThrow('FORBIDDEN')
})
