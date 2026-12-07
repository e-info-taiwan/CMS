/* eslint-env jest, node */
/* eslint-disable @typescript-eslint/no-var-requires */
const fs = require('fs')
const path = require('path')
const { PrismaClient } = require('@prisma/client')
const { PostgresStore } = require('./store')
const { McpProvider } = require('./provider')
const { hash, challenge, randomToken } = require('./crypto')
const { config } = require('./test-helpers')
const { executeDraft } = require('./drafts')

// Explicit opt-in only; never fall back to the application's DATABASE_URL.
// Use a disposable test DB. Each run creates/drops only its own random schema.
const databaseUrl = process.env.EIC_MCP_TEST_DATABASE_URL
const integration = databaseUrl ? describe : describe.skip
integration('PostgreSQL shared OAuth store', () => {
  const schema =
    'mcp_test_' +
    randomToken()
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 20)
  let clients, stores, providers
  beforeAll(async () => {
    const url = new URL(databaseUrl)
    if (!['postgres:', 'postgresql:'].includes(url.protocol))
      throw Error('PostgreSQL test URL required')
    url.searchParams.set('schema', schema)
    clients = [1, 2].map(
      () => new PrismaClient({ datasources: { postgresql: { url: url.href } } })
    )
    await clients[0].$executeRawUnsafe(`CREATE SCHEMA "${schema}"`)
    const migration = fs.readFileSync(
      path.resolve(
        __dirname,
        '../migrations/20261123090000_add_mcp_oauth_store/migration.sql'
      ),
      'utf8'
    )
    for (const sql of migration.split(';').filter((sql) => sql.trim()))
      await clients[0].$executeRawUnsafe(sql)
    stores = clients.map((client) => new PostgresStore(client))
    providers = stores.map(
      (store) =>
        new McpProvider(store, config, async () => ({
          id: '1',
          name: 'Test',
          email: 'test@example.org',
          role: 'editor',
        }))
    )
  }, 30000)
  afterAll(async () => {
    if (!clients) return
    try {
      await clients[0].$executeRawUnsafe(
        `DROP SCHEMA IF EXISTS "${schema}" CASCADE`
      )
    } finally {
      await Promise.all(clients.map((client) => client.$disconnect()))
    }
  })
  async function prepare() {
    const code = randomToken(),
      verifier = randomToken()
    await stores[0].put(
      `code:${hash(code)}`,
      'code',
      {
        clientId: 'test-client',
        redirectUri: config.redirects[1],
        resource: config.resource,
        userId: '1',
        email: 'test@example.org',
        scopes: ['cms:read', 'offline_access'],
        codeChallenge: challenge(verifier),
      },
      new Date(Date.now() + 60000)
    )
    const client = await providers[0].clientsStore.getClient('test-client')
    return { code, verifier, client }
  }
  test('two connections cannot redeem the same code twice', async () => {
    const { code, verifier, client } = await prepare()
    const results = await Promise.allSettled(
      providers.map((provider) =>
        provider.exchangeAuthorizationCode(
          client,
          code,
          verifier,
          config.redirects[1],
          new URL(config.resource)
        )
      )
    )
    expect(
      results.filter((result) => result.status === 'fulfilled')
    ).toHaveLength(1)
    expect(
      results.filter((result) => result.status === 'rejected')
    ).toHaveLength(1)
  })
  test('concurrent refresh reuse commits revocation across connections', async () => {
    const { code, verifier, client } = await prepare()
    const token = await providers[0].exchangeAuthorizationCode(
      client,
      code,
      verifier,
      config.redirects[1],
      new URL(config.resource)
    )
    const results = await Promise.allSettled(
      providers.map((provider) =>
        provider.exchangeRefreshToken(client, token.refresh_token)
      )
    )
    const success = results.filter((result) => result.status === 'fulfilled')
    expect(success).toHaveLength(1)
    await expect(
      providers[0].identity(success[0].value.access_token)
    ).rejects.toThrow()
    await expect(providers[1].identity(token.access_token)).rejects.toThrow()
  })
  test('rate counters are shared and revocation is scoped to the owner', async () => {
    const key = 'rate:test:' + randomToken()
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        stores[index % 2].rate(key, 3, 900)
      )
    )
    expect(results.filter(Boolean)).toHaveLength(3)
    const other = 'grant:' + randomToken()
    await stores[0].put(
      other,
      'grant',
      { userId: '2', revoked: false },
      new Date(Date.now() + 60000)
    )
    await stores[1].revokeAll('1')
    expect(await stores[0].grants('1')).toEqual([])
    expect((await stores[0].get(other)).payload.revoked).toBe(false)
  })
  test('shared leases reject a second owner and do not allow an old owner to release a new lease', async () => {
    const key = 'lease:test:' + randomToken()
    const results = await Promise.all(
      stores.map((store, index) => store.reserve(key, String(index), 60))
    )
    expect(results.filter(Boolean)).toHaveLength(1)
    const owner = String(results.indexOf(true))
    await stores[0].release(key, 'wrong-owner')
    expect(await stores[1].reserve(key, 'new', 60)).toBe(false)
    await stores[0].release(key, owner)
    expect(await stores[1].reserve(key, 'new', 60)).toBe(true)
  })
  test('draft idempotency and version locks are atomic across real PostgreSQL transactions', async () => {
    await clients[0].$executeRawUnsafe(
      'CREATE TABLE "Post" (id SERIAL PRIMARY KEY, title TEXT NOT NULL, subtitle TEXT, state TEXT NOT NULL, "publishTime" TIMESTAMP NOT NULL, "updatedAt" TIMESTAMP, brief JSONB, content JSONB, owner TEXT NOT NULL)'
    )
    const identity = {
      user: { id: '1', role: 'editor' },
      clientId: 'test-client',
      scopes: ['cms:read', 'cms:write'],
    }
    // The store/locks/transactions are real; these delegates isolate the narrow
    // Post schema from the production database. Keystone's facade has its own test.
    const runners = clients.map(
      (client) => (_identity, action) =>
        client.$transaction(
          (tx) =>
            action({
              prisma: tx,
              query: {
                Post: {
                  findMany: async (args) => {
                    const rows = await tx.$queryRawUnsafe(
                      'SELECT * FROM "Post" WHERE id=$1 AND owner=$2',
                      Number(args.where.AND[0].id.equals),
                      '1'
                    )
                    return rows.map((row) => ({ ...row, id: String(row.id) }))
                  },
                },
              },
              db: {
                Post: {
                  createOne: async ({ data }) =>
                    (
                      await tx.$queryRawUnsafe(
                        'INSERT INTO "Post" (title,state,"publishTime",owner) VALUES ($1,$2,$3,$4) RETURNING id',
                        data.title,
                        data.state,
                        new Date(data.publishTime),
                        '1'
                      )
                    )[0],
                  updateOne: async ({ where, data }) =>
                    tx.$executeRawUnsafe(
                      'UPDATE "Post" SET title=$1,"updatedAt"=NOW() WHERE id=$2',
                      data.title,
                      Number(where.id)
                    ),
                },
              },
            }),
          { timeout: 10000 }
        )
    )
    const input = { title: 'Draft', idempotencyKey: 'pg-create-request-01' }
    const created = await Promise.all(
      runners.map((runner) =>
        executeDraft('create_post_draft', input, identity, runner)
      )
    )
    expect(created[0].id).toBe(created[1].id)
    expect(created.filter((result) => result.replayed)).toHaveLength(1)
    const changed = await Promise.allSettled(
      runners.map((runner, index) =>
        executeDraft(
          'update_post_draft',
          {
            postId: created[0].id,
            expectedVersion: created[0].version,
            changes: { title: 'Changed ' + index },
            idempotencyKey: 'pg-update-request-0' + index,
          },
          identity,
          runner
        )
      )
    )
    expect(
      changed.filter((result) => result.status === 'fulfilled')
    ).toHaveLength(1)
    expect(
      changed.find((result) => result.status === 'rejected').reason.code
    ).toBe('VERSION_CONFLICT')
  })
})
