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

describe('search_photos', () => {
  const findMany = jest.fn()
  const search = (args, who = identity) =>
    executeTool(
      'search_photos',
      args,
      { query: { Photo: { findMany } } },
      who,
      config.secret
    )
  const createdAt = '2026-12-22T03:48:35.000Z'
  const photo = {
    id: '7',
    name: 'AP10',
    createdAt,
    resized: { original: 'https://cdn.example/7.jpg' },
    imageFile: { url: '/images/7.jpg' },
  }
  beforeEach(() => findMany.mockReset())

  test('latest photo and stable pagination across ties and undated records', async () => {
    const tied = {
      id: '6',
      name: 'AP9',
      createdAt,
      imageFile: { url: 'https://cdn.example/6.jpg' },
    }
    const legacy = { id: '8', name: 'AP8', createdAt: null }
    findMany
      .mockResolvedValueOnce([photo, tied])
      .mockResolvedValueOnce([tied])
      .mockResolvedValueOnce([legacy])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([legacy, { ...legacy, id: '2' }])
      .mockResolvedValueOnce([{ ...legacy, id: '2' }])
    const first = await search({ pageSize: 1 })
    expect(first.items).toEqual([
      { id: '7', name: 'AP10', createdAt, url: 'https://cdn.example/7.jpg' },
    ])
    expect(findMany.mock.calls[0][0]).toMatchObject({
      take: 2,
      where: { createdAt: { not: { equals: null } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    })
    const next = (cursor) => search({ pageSize: 1, cursor })
    const second = await next(first.nextCursor)
    expect(findMany.mock.calls[1][0].where.OR).toEqual([
      { createdAt: { lt: createdAt } },
      { createdAt: { equals: createdAt }, id: { lt: '7' } },
    ])
    expect(second.items[0].url).toBe('https://cdn.example/6.jpg')
    const third = await next(second.nextCursor)
    expect(third.items[0]).toMatchObject({ id: '8', url: null })
    const last = await next(third.nextCursor)
    expect(findMany.mock.calls[5][0].where).toEqual({
      createdAt: { equals: null },
      id: { lt: '8' },
    })
    expect(last.nextCursor).toBeNull()
  })

  test('binds cursor to keyword and grant, denies unauthorized access', async () => {
    findMany.mockResolvedValueOnce([photo, photo])
    const { nextCursor: cursor } = await search({ q: ' AP ', pageSize: 1 })
    expect(findMany.mock.calls[0][0].where.name).toEqual({
      contains: 'AP',
      mode: 'insensitive',
    })
    await expect(search({ q: 'other', cursor })).rejects.toThrow(
      'INVALID_CURSOR'
    )
    await expect(
      search({ q: 'AP', cursor }, { ...identity, grantKey: 'other' })
    ).rejects.toThrow('INVALID_CURSOR')
    await expect(search({ pageSize: 51 })).rejects.toThrow('INVALID_ARGUMENTS')
    for (const who of [
      { ...identity, scopes: [] },
      { ...identity, user: { id: '1', role: 'contributor' } },
    ]) {
      expect(require('./tools').toolVisible('search_photos', who)).toBe(false)
      await expect(search({}, who)).rejects.toThrow('FORBIDDEN')
    }
    expect(findMany).toHaveBeenCalledTimes(1)
  })
})

test('publication order uses a signed time and ID cursor and keeps legacy ID sorting', async () => {
  const publishTime = '2025-01-02T03:04:05.000Z'
  const findMany = jest.fn(async () => [
    { id: '15', publishTime },
    { id: '9', publishTime },
  ])
  const search = (args) =>
    executeTool(
      'search_posts',
      args,
      { query: { Post: { findMany } } },
      identity,
      config.secret
    )
  const args = { order: 'publishTime_desc', state: 'published', pageSize: 1 }
  const { nextCursor } = await search(args)
  await search({ ...args, cursor: nextCursor })
  expect(findMany.mock.calls[1][0].where.AND).toContainEqual({
    OR: [
      { publishTime: { lt: publishTime } },
      { publishTime: { equals: publishTime }, id: { lt: '15' } },
    ],
  })
  await expect(
    search({ ...args, cursor: nextCursor, order: 'id_asc' })
  ).rejects.toThrow('INVALID_CURSOR')
  await search({})
  expect(findMany.mock.calls[2][0].orderBy).toEqual([{ id: 'asc' }])
})
