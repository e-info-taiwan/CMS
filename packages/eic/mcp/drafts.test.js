/* eslint-env jest, node */
/* eslint-disable @typescript-eslint/no-var-requires */
const {
  executeDraft,
  draftSchemas,
  publishingSchemas,
  draftText,
  postVersion,
  createDraftRunner,
} = require('./drafts')
const { config: keystoneConfig, list } = require('@keystone-6/core')
const { text } = require('@keystone-6/core/fields')
const identity = {
  user: {
    id: '1',
    name: 'Editor',
    email: 'editor@example.org',
    role: 'editor',
  },
  clientId: 'test-client',
  scopes: ['cms:read', 'cms:write'],
}

// Transactional fixture for concurrency/rollback contracts; optional PostgreSQL
// suite separately tests actual database locks and conditional writes.
function fixture() {
  const posts = new Map(),
    records = new Map()
  let serial = Promise.resolve(),
    nextId = 1
  const prisma = {
    $queryRawUnsafe: jest.fn(async (sql, key) =>
      sql.includes('FROM "McpRecord"')
        ? records.has(key)
          ? [structuredClone(records.get(key))]
          : []
        : []
    ),
    user: { findUnique: jest.fn(async () => ({ ...identity.user })) },
    $executeRawUnsafe: jest.fn(async (sql, key, kind, payload, expiresAt) => {
      if (sql.startsWith('UPDATE')) {
        records.get(key).payload = JSON.parse(kind)
        return 1
      }
      records.set(key, { key, kind, payload: JSON.parse(payload), expiresAt })
      return 1
    }),
  }
  const context = {
    prisma,
    query: {
      Post: {
        findMany: jest.fn(async (args) => {
          const id = args.where.AND[0].id.equals,
            owner = args.where.AND[1].createdBy?.id.equals
          const row = posts.get(id)
          return row && (!owner || row.owner === owner)
            ? [structuredClone(row)]
            : []
        }),
      },
    },
    db: {
      Post: {
        createOne: jest.fn(async ({ data }) => {
          const id = String(nextId++)
          posts.set(id, { ...data, id, owner: '1', updatedAt: null })
          return { id }
        }),
        updateOne: jest.fn(async ({ where, data }) => {
          const row = posts.get(where.id)
          if (row.locked) throw Error('editing lock')
          Object.assign(row, data, { updatedAt: new Date().toISOString() })
          return row
        }),
      },
    },
  }
  context.withSession = jest.fn(() => context)
  const runner = async (_identity, action) => {
    const before = serial
    let release
    serial = new Promise((resolve) => {
      release = resolve
    })
    await before
    const postSnapshot = structuredClone(posts),
      recordSnapshot = structuredClone(records)
    try {
      return await action(context)
    } catch (error) {
      posts.clear()
      records.clear()
      for (const [key, value] of postSnapshot) posts.set(key, value)
      for (const [key, value] of recordSnapshot) records.set(key, value)
      throw error
    } finally {
      release()
    }
  }
  return { runner, context, posts, records }
}
const createInput = () =>
  draftSchemas.create_post_draft.parse({
    title: 'My draft',
    contentText: 'Line one\nLine two',
    idempotencyKey: 'request-create-0001',
  })

test('create saves only draft fields, returns version, and same idempotency key replays without another write', async () => {
  const f = fixture(),
    input = createInput()
  const created = await executeDraft(
    'create_post_draft',
    input,
    identity,
    f.runner
  )
  expect(created).toMatchObject({ id: '1', state: 'draft', replayed: false })
  expect(created.version).toMatch(/^[a-f0-9]{64}$/)
  expect(f.context.db.Post.createOne.mock.calls[0][0].data).toMatchObject({
    state: 'draft',
    content: draftText(input.contentText),
  })
  const replay = await executeDraft(
    'create_post_draft',
    input,
    identity,
    f.runner
  )
  expect(replay).toEqual({ ...created, replayed: true })
  expect(f.context.db.Post.createOne).toHaveBeenCalledTimes(1)
  await expect(
    executeDraft(
      'create_post_draft',
      { ...input, title: 'Different' },
      identity,
      f.runner
    )
  ).rejects.toThrow('IDEMPOTENCY_CONFLICT')
})

test('concurrent edits with same version allow one writer, preserve unspecified content and reject stale retry', async () => {
  const f = fixture(),
    created = await executeDraft(
      'create_post_draft',
      createInput(),
      identity,
      f.runner
    )
  const input = {
    postId: '1',
    expectedVersion: created.version,
    changes: { title: 'Updated' },
    idempotencyKey: 'update-request-0001',
  }
  const results = await Promise.allSettled([
    executeDraft('update_post_draft', input, identity, f.runner),
    executeDraft(
      'update_post_draft',
      {
        ...input,
        idempotencyKey: 'update-request-0002',
        changes: { title: 'Conflict' },
      },
      identity,
      f.runner
    ),
  ])
  expect(results.filter((row) => row.status === 'fulfilled')).toHaveLength(1)
  expect(results.find((row) => row.status === 'rejected').reason.code).toBe(
    'VERSION_CONFLICT'
  )
  expect(f.posts.get('1').content).toEqual(draftText('Line one\nLine two'))
  const replay = await executeDraft(
    'update_post_draft',
    input,
    identity,
    f.runner
  )
  expect(replay.replayed).toBe(true)
  expect(f.context.db.Post.updateOne).toHaveBeenCalledTimes(1)
})

test('published, invisible and locked posts cannot be mutated; denied requests leave no idempotency success', async () => {
  const f = fixture(),
    created = await executeDraft(
      'create_post_draft',
      createInput(),
      identity,
      f.runner
    )
  const input = {
    postId: '1',
    expectedVersion: created.version,
    changes: { title: 'Blocked' },
    idempotencyKey: 'update-request-0001',
  }
  f.posts.get('1').state = 'published'
  await expect(
    executeDraft('update_post_draft', input, identity, f.runner)
  ).rejects.toThrow('NOT_A_DRAFT')
  f.posts.get('1').state = 'draft'
  f.posts.get('1').owner = '2'
  await expect(
    executeDraft('update_post_draft', input, identity, f.runner)
  ).rejects.toThrow('NOT_FOUND')
  f.posts.get('1').owner = '1'
  f.posts.get('1').locked = true
  await expect(
    executeDraft('update_post_draft', input, identity, f.runner)
  ).rejects.toThrow('editing lock')
  expect(f.records.size).toBe(1)
})

test('schemas reject publisher/owner/role injection and empty patches; cms:write is mandatory', async () => {
  const input = createInput()
  for (const extra of [
    { state: 'published' },
    { createdBy: '2' },
    { role: 'admin' },
    { tags: [] },
  ])
    expect(
      draftSchemas.create_post_draft.safeParse({ ...input, ...extra }).success
    ).toBe(false)
  expect(
    draftSchemas.update_post_draft.safeParse({
      postId: '1',
      expectedVersion: 'a'.repeat(64),
      changes: {},
      idempotencyKey: 'update-request-0001',
    }).success
  ).toBe(false)
  await expect(
    executeDraft(
      'create_post_draft',
      input,
      { ...identity, scopes: ['cms:read'] },
      jest.fn()
    )
  ).rejects.toThrow('FORBIDDEN')
  expect(postVersion({ id: '1', content: 'a' })).not.toBe(
    postVersion({ id: '1', content: 'b' })
  )
})

test('registered Keystone transaction facade keeps sessions and Prisma delegates isolated', async () => {
  const transactions = []
  const prisma = {
    $transaction: async (action) => {
      const tx = {
        post: {
          findMany: jest.fn(async () => [{ id: 'abc', title: 'visible' }]),
          create: jest.fn(async ({ data }) => ({ id: 'new', ...data })),
        },
      }
      transactions.push(tx)
      return action(tx)
    },
  }
  const config = keystoneConfig({
    db: { provider: 'postgresql', url: 'postgresql://unused' },
    lists: {
      Post: list({
        fields: { title: text() },
        access: { operation: { query: () => true, create: () => true } },
        hooks: {
          resolveInput: ({ resolvedData, context }) => ({
            ...resolvedData,
            title: `${context.session.itemId}:${resolvedData.title}`,
          }),
        },
      }),
    },
  })
  const runner = createDraftRunner(config, prisma)
  await Promise.all(
    ['1', '2'].map((id) =>
      runner({ ...identity, user: { id, role: 'editor' } }, async (context) => {
        await Promise.resolve()
        expect(context.session.itemId).toBe(id)
        expect(
          await context.query.Post.findMany({ query: 'id title' })
        ).toEqual([{ id: 'abc', title: 'visible' }])
        expect(
          await context.db.Post.createOne({ data: { title: 'draft' } })
        ).toMatchObject({ title: `${id}:draft` })
      })
    )
  )
  expect(transactions).toHaveLength(2)
  transactions.forEach((tx) =>
    expect(tx.post.findMany).toHaveBeenCalledTimes(1)
  )
})

test('relation-only edits change the draft version even if updatedAt has the same millisecond', () => {
  const post = {
    id: '1',
    updatedAt: '2026-11-23T00:00:00.000Z',
    tags: [{ id: '1', name: 'one' }],
    heroImage: { id: '2' },
  }
  expect(postVersion(post)).not.toBe(
    postVersion({ ...post, tags: [{ id: '3' }] })
  )
  expect(postVersion(post)).not.toBe(
    postVersion({ ...post, heroImage: { id: '3' } })
  )
  expect(postVersion(post)).toBe(postVersion({ ...post, tags: [{ id: '1' }] }))
})

const publisher = {
  ...identity,
  scopes: ['cms:read', 'cms:write', 'cms:publish'],
}
const { processPostSchedule, runScheduledPosts } = require('./scheduled-posts')
async function publishingFixture(state = 'draft') {
  const f = fixture()
  await executeDraft('create_post_draft', createInput(), publisher, f.runner)
  f.posts.get('1').state = state
  return f
}
const transition = (f) => ({
  postId: '1',
  expectedVersion: postVersion(f.posts.get('1')),
  idempotencyKey: 'publish-request-0001',
})
async function scheduleFixture() {
  const f = await publishingFixture()
  const input = {
    ...transition(f),
    publishTime: new Date(Date.now() + 3600000).toISOString(),
  }
  const result = await executeDraft('schedule_post', input, publisher, f.runner)
  return { ...f, input, result }
}
function makeDue(f) {
  const past = new Date(Date.now() - 60000).toISOString()
  f.posts.get('1').publishTime = past
  f.records.get('post-schedule:1').payload.publishTime = past
}

test('updating published content preserves publication state/time, rejects stale versions, and replays once', async () => {
  const f = await publishingFixture('published'),
    original = structuredClone(f.posts.get('1'))
  const input = { ...transition(f), changes: { title: 'Corrected title' } }
  const result = await executeDraft('update_post', input, publisher, f.runner)
  expect(result).toMatchObject({
    state: 'published',
    publishTime: original.publishTime,
  })
  expect(f.posts.get('1').content).toEqual(original.content)
  expect(f.posts.get('1').title).toBe('Corrected title')
  expect(await executeDraft('update_post', input, publisher, f.runner)).toEqual(
    { ...result, replayed: true }
  )
  await expect(
    executeDraft(
      'update_post',
      { ...input, idempotencyKey: 'another-request-0001' },
      publisher,
      f.runner
    )
  ).rejects.toThrow('VERSION_CONFLICT')
  expect(f.context.db.Post.updateOne).toHaveBeenCalledTimes(1)
})

test.each(['draft', 'scheduled'])(
  'publish_post immediately publishes %s once and preserves content',
  async (state) => {
    const f = await publishingFixture(state),
      input = transition(f),
      before = Date.now()
    const result = await executeDraft(
      'publish_post',
      input,
      publisher,
      f.runner
    )
    expect(result.state).toBe('published')
    expect(Date.parse(result.publishTime)).toBeGreaterThanOrEqual(before)
    expect(f.posts.get('1').content).toEqual(draftText('Line one\nLine two'))
    expect(
      await executeDraft('publish_post', input, publisher, f.runner)
    ).toEqual({ ...result, replayed: true })
    expect(f.context.db.Post.updateOne).toHaveBeenCalledTimes(1)
  }
)

test('publishing needs the new scope and permitted role; ownership, locks and inactive states remain enforced', async () => {
  const f = await publishingFixture()
  for (const tool of ['update_post', 'publish_post', 'schedule_post']) {
    const input = {
      ...transition(f),
      ...(tool === 'update_post'
        ? { changes: { title: 'Changed' } }
        : tool === 'schedule_post'
        ? { publishTime: new Date(Date.now() + 3600000).toISOString() }
        : {}),
    }
    await expect(executeDraft(tool, input, identity, f.runner)).rejects.toThrow(
      'FORBIDDEN'
    )
    await expect(
      executeDraft(
        tool,
        input,
        { ...publisher, user: { ...publisher.user, role: 'contributor' } },
        f.runner
      )
    ).rejects.toThrow('FORBIDDEN')
  }
  f.posts.get('1').owner = '2'
  await expect(
    executeDraft('publish_post', transition(f), publisher, f.runner)
  ).rejects.toThrow('NOT_FOUND')
  f.posts.get('1').owner = '1'
  f.posts.get('1').locked = true
  await expect(
    executeDraft('publish_post', transition(f), publisher, f.runner)
  ).rejects.toThrow('editing lock')
  f.posts.get('1').locked = false
  for (const state of ['archived', 'invisible', 'published']) {
    f.posts.get('1').state = state
    await expect(
      executeDraft('publish_post', transition(f), publisher, f.runner)
    ).rejects.toThrow('INVALID_POST_STATE')
    await expect(
      executeDraft(
        'schedule_post',
        {
          ...transition(f),
          publishTime: new Date(Date.now() + 3600000).toISOString(),
        },
        publisher,
        f.runner
      )
    ).rejects.toThrow('INVALID_POST_STATE')
  }
})

test('schedule accepts a timezone, normalizes UTC, rejects past/invalid times, and reschedules one durable job', async () => {
  const f = await publishingFixture()
  for (const value of [
    '2027-01-01T09:00:00',
    'invalid',
    '2027-02-30T09:00:00+08:00',
  ])
    expect(
      publishingSchemas.schedule_post.safeParse({
        ...transition(f),
        publishTime: value,
      }).success
    ).toBe(false)
  await expect(
    executeDraft(
      'schedule_post',
      { ...transition(f), publishTime: '2020-01-01T00:00:00Z' },
      publisher,
      f.runner
    )
  ).rejects.toThrow('PUBLISH_TIME_MUST_BE_FUTURE')
  const input = publishingSchemas.schedule_post.parse({
    ...transition(f),
    publishTime: '2099-01-01T09:00:00+08:00',
  })
  const result = await executeDraft('schedule_post', input, publisher, f.runner)
  expect(result).toMatchObject({
    state: 'scheduled',
    publishTime: '2099-01-01T01:00:00.000Z',
  })
  expect(f.records.get('post-schedule:1').payload).toMatchObject({
    userId: '1',
    status: 'pending',
    publishTime: result.publishTime,
  })
  expect(
    await executeDraft('schedule_post', input, publisher, f.runner)
  ).toEqual({ ...result, replayed: true })
  await executeDraft(
    'schedule_post',
    {
      ...transition(f),
      idempotencyKey: 'reschedule-request-0001',
      publishTime: '2099-01-02T00:00:00Z',
    },
    publisher,
    f.runner
  )
  expect(
    [...f.records.values()].filter((row) => row.kind === 'post_schedule')
  ).toHaveLength(1)
  expect(f.records.get('post-schedule:1').payload.publishTime).toBe(
    '2099-01-02T00:00:00.000Z'
  )
})

test('schedule persistence failure rolls back article state and idempotency result', async () => {
  const f = await publishingFixture(),
    before = structuredClone(f.posts.get('1'))
  f.context.prisma.$executeRawUnsafe.mockImplementation(async () => {
    throw Error('database failure')
  })
  await expect(
    executeDraft(
      'schedule_post',
      { ...transition(f), publishTime: '2099-01-01T00:00:00Z' },
      publisher,
      f.runner
    )
  ).rejects.toThrow('database failure')
  expect(f.posts.get('1')).toEqual(before)
  expect(f.records.size).toBe(1)
})

test('scheduler publishes once across competing workers, preserves selected time, and late tool retries do not reschedule', async () => {
  const f = await scheduleFixture()
  expect(await processPostSchedule('1', f.runner)).toBe('not_due')
  makeDue(f)
  const time = f.posts.get('1').publishTime
  expect(
    (
      await Promise.all([
        processPostSchedule('1', f.runner),
        processPostSchedule('1', f.runner),
      ])
    ).sort()
  ).toEqual(['published', 'skipped'])
  expect(f.posts.get('1')).toMatchObject({
    state: 'published',
    publishTime: time,
  })
  expect(f.context.withSession).toHaveBeenCalledWith(
    expect.objectContaining({
      itemId: '1',
      data: expect.objectContaining({ role: 'editor' }),
    })
  )
  expect(
    await executeDraft('schedule_post', f.input, publisher, f.runner)
  ).toEqual({ ...f.result, replayed: true })
  expect(f.posts.get('1').state).toBe('published')
})

test.each(['draft', 'published', 'changed-time'])(
  'scheduler cancels stale jobs after CMS changes: %s',
  async (change) => {
    const f = await scheduleFixture()
    makeDue(f)
    if (change === 'changed-time')
      f.posts.get('1').publishTime = '2099-01-01T00:00:00Z'
    else f.posts.get('1').state = change
    expect(await processPostSchedule('1', f.runner)).toBe('cancelled')
    expect(f.records.get('post-schedule:1').payload.status).toBe('cancelled')
    expect(f.context.db.Post.updateOne).toHaveBeenCalledTimes(1)
  }
)

test.each(['missing', 'contributor', 'changed-email', 'changed-owner'])(
  'scheduler blocks jobs after loss of authorization: %s',
  async (change) => {
    const f = await scheduleFixture()
    makeDue(f)
    if (change === 'missing')
      f.context.prisma.user.findUnique.mockResolvedValue(null)
    if (change === 'contributor')
      f.context.prisma.user.findUnique.mockResolvedValue({
        ...identity.user,
        role: 'contributor',
      })
    if (change === 'changed-email')
      f.context.prisma.user.findUnique.mockResolvedValue({
        ...identity.user,
        email: 'different@example.org',
      })
    if (change === 'changed-owner') f.posts.get('1').owner = '2'
    expect(await processPostSchedule('1', f.runner)).toBe('blocked')
    expect(f.posts.get('1').state).toBe('scheduled')
  }
)

test('scheduler rolls back on an active CMS edit lock and retries after the lock clears', async () => {
  const f = await scheduleFixture()
  makeDue(f)
  f.posts.get('1').locked = true
  await expect(processPostSchedule('1', f.runner)).rejects.toThrow(
    'editing lock'
  )
  expect(f.records.get('post-schedule:1').payload.status).toBe('pending')
  f.posts.get('1').locked = false
  expect(await processPostSchedule('1', f.runner)).toBe('published')
})

test('batch worker defaults to dry run, selects MCP jobs only and reports failures', async () => {
  const context = {
    prisma: {
      $queryRawUnsafe: jest.fn(async () => [{ payload: { postId: '1' } }]),
    },
  }
  const runner = jest.fn(async () => {
    throw Error('offline')
  })
  expect(await runScheduledPosts(context, runner)).toMatchObject({
    due: 1,
    published: 0,
  })
  expect(runner).not.toHaveBeenCalled()
  expect(context.prisma.$queryRawUnsafe.mock.calls[0][0]).toContain(
    "kind='post_schedule'"
  )
  expect(await runScheduledPosts(context, runner, true)).toMatchObject({
    failed: 1,
  })
})
