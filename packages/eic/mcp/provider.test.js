/* eslint-disable @typescript-eslint/no-var-requires */
/* eslint-env jest, node */
const { McpProvider } = require('./provider')
const { hash, challenge, randomToken } = require('./crypto')
const { ClientStore, clientRedirectAllowed } = require('./clients')
const { readMcpConfig } = require('./config')
const { MemoryStore, config } = require('./test-helpers')

function setup() {
  const store = new MemoryStore(),
    user = {
      id: '1',
      name: 'Editor',
      email: 'editor@example.org',
      role: 'editor',
    }
  const load = jest.fn(async () => user)
  const provider = new McpProvider(store, config, load)
  return { store, user, load, provider }
}
async function codeFor(store, changes = {}) {
  const code = randomToken(),
    verifier = randomToken()
  await store.put(
    `code:${hash(code)}`,
    'code',
    {
      clientId: 'test-client',
      redirectUri: config.redirects[1],
      resource: config.resource,
      userId: '1',
      email: 'editor@example.org',
      scopes: ['cms:read', 'offline_access'],
      codeChallenge: challenge(verifier),
      ...changes,
    },
    new Date(Date.now() + 60000)
  )
  return { code, verifier }
}
async function issue(fixture) {
  const { code, verifier } = await codeFor(fixture.store)
  const client = await fixture.provider.clientsStore.getClient('test-client')
  return fixture.provider.exchangeAuthorizationCode(
    client,
    code,
    verifier,
    config.redirects[1],
    new URL(config.resource)
  )
}

test('authorization code is atomic, resource/client/redirect/PKCE bound and not consumed by invalid exchange', async () => {
  const { provider, store } = setup(),
    { code, verifier } = await codeFor(store)
  const client = await provider.clientsStore.getClient('test-client')
  await expect(
    provider.exchangeAuthorizationCode(
      client,
      code,
      verifier,
      'https://evil.example/',
      new URL(config.resource)
    )
  ).rejects.toThrow()
  await expect(
    provider.exchangeAuthorizationCode(
      client,
      code,
      'wrong',
      config.redirects[1],
      new URL(config.resource)
    )
  ).rejects.toThrow()
  await expect(
    provider.exchangeAuthorizationCode(
      client,
      code,
      verifier,
      config.redirects[1],
      new URL('https://other.example/mcp')
    )
  ).rejects.toThrow()
  const results = await Promise.allSettled(
    [1, 2].map(() =>
      provider.exchangeAuthorizationCode(
        client,
        code,
        verifier,
        config.redirects[1],
        new URL(config.resource)
      )
    )
  )
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1)
})

test('refresh rotates atomically and reused refresh commits family revocation', async () => {
  const fixture = setup(),
    first = await issue(fixture),
    { provider } = fixture
  const client = await provider.clientsStore.getClient('test-client')
  const second = await provider.exchangeRefreshToken(
    client,
    first.refresh_token
  )
  expect(second.refresh_token).not.toBe(first.refresh_token)
  await expect(provider.identity(second.access_token)).resolves.toMatchObject({
    user: { id: '1' },
  })
  await expect(
    provider.exchangeRefreshToken(client, first.refresh_token)
  ).rejects.toThrow()
  await expect(provider.identity(first.access_token)).rejects.toThrow()
  await expect(provider.identity(second.access_token)).rejects.toThrow()
})

test('latest role, account email and deletion are checked on every request', async () => {
  const fixture = setup(),
    token = await issue(fixture)
  fixture.user.role = 'contributor'
  expect((await fixture.provider.identity(token.access_token)).user.role).toBe(
    'contributor'
  )
  fixture.user.email = 'someone-else@example.org'
  await expect(fixture.provider.identity(token.access_token)).rejects.toThrow()
  fixture.load.mockResolvedValue(null)
  await expect(fixture.provider.identity(token.access_token)).rejects.toThrow()
})

test('revoking one grant does not revoke an independent connection', async () => {
  const fixture = setup(),
    a = await issue(fixture),
    b = await issue(fixture)
  const client = await fixture.provider.clientsStore.getClient('test-client')
  await fixture.provider.revokeToken(client, { token: a.access_token })
  await expect(fixture.provider.identity(a.access_token)).rejects.toThrow()
  await expect(
    fixture.provider.identity(b.access_token)
  ).resolves.toMatchObject({ user: { id: '1' } })
  for (const row of fixture.store.rows.values())
    expect(JSON.stringify(row)).not.toContain(b.access_token)
})

test('CIMD uses allowlist, validates identity and redirects, and accepts plural none capability', async () => {
  const store = new MemoryStore(),
    fetch = jest.fn(async () => ({
      client_id: config.cimd[0],
      redirect_uris: [config.redirects[0]],
      token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
      token_endpoint_auth_method: 'private_key_jwt',
    }))
  const clients = new ClientStore(store, config, fetch)
  expect(await clients.getClient('https://127.0.0.1/client')).toBeUndefined()
  expect(fetch).not.toHaveBeenCalled()
  expect(
    (await clients.getClient(config.cimd[0])).token_endpoint_auth_method
  ).toBe('none')
  const bad = new ClientStore(new MemoryStore(), config, async () => ({
    client_id: config.cimd[0],
    redirect_uris: ['https://evil.example/callback'],
  }))
  await expect(bad.getClient(config.cimd[0])).rejects.toThrow()
})

test('native CIMD accepts only declared loopback callbacks and varies only their port', async () => {
  const id = 'https://chatgpt.com/oauth/codex/client.json'
  const document = {
    client_id: id,
    application_type: 'native',
    redirect_uris: ['http://127.0.0.1/callback'],
    token_endpoint_auth_method: 'none',
  }
  const fetch = jest.fn(async () => document)
  expect(
    await new ClientStore(new MemoryStore(), config, fetch).getClient(id)
  ).toBeUndefined()
  expect(fetch).not.toHaveBeenCalled()
  const conf = { ...config, cimd: [id] }
  const client = await new ClientStore(
    new MemoryStore(),
    conf,
    fetch
  ).getClient(id)
  expect(clientRedirectAllowed(client, 'http://127.0.0.1:60512/callback')).toBe(
    true
  )
  for (const uri of [
    'http://localhost:60512/callback',
    'http://127.0.0.2:60512/callback',
    'http://127.0.0.1.evil.example:60512/callback',
    'http://127.0.0.1:60512/other',
    'http://127.0.0.1:60512/callback?extra=1',
    'http://127.0.0.1:60512/callback#fragment',
    'http://user@127.0.0.1:60512/callback',
    'https://127.0.0.1:60512/callback',
    'http://2130706433:60512/callback',
  ])
    expect(clientRedirectAllowed(client, uri)).toBe(false)
  expect(
    clientRedirectAllowed(
      { ...client, application_type: 'web' },
      'http://127.0.0.1:60512/callback'
    )
  ).toBe(false)
  expect(
    clientRedirectAllowed(
      { ...client, source: 'dcr' },
      'http://127.0.0.1:60512/callback'
    )
  ).toBe(false)
  for (const uri of ['http://localhost/callback', 'http://[::1]/callback']) {
    const native = await new ClientStore(new MemoryStore(), conf, async () => ({
      ...document,
      redirect_uris: [uri],
    })).getClient(id)
    expect(
      clientRedirectAllowed(native, uri.replace('/callback', ':60512/callback'))
    ).toBe(true)
  }
  for (const changes of [
    { application_type: 'web' },
    { application_type: undefined },
    ...[
      'http://192.168.1.1/callback',
      'http://example.com/callback',
      'http://127.0.0.2/callback',
      'http://user@localhost/callback',
      'http://localhost/callback#fragment',
      'https://evil.example/callback',
      'http://2130706433/callback',
      'http://localhost:0/callback',
    ].map((uri) => ({ redirect_uris: [uri] })),
  ]) {
    const invalid = new ClientStore(new MemoryStore(), conf, async () => ({
      ...document,
      ...changes,
    }))
    await expect(invalid.getClient(id)).rejects.toThrow(
      'Invalid or unsupported CIMD'
    )
  }
})

test('DCR cannot grant roles, arbitrary redirects, secrets or write scopes', async () => {
  const clients = new ClientStore(new MemoryStore(), config)
  const input = {
    client_name: 'Claude',
    redirect_uris: [config.redirects[1]],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
  }
  await expect(clients.registerClient(input)).resolves.toMatchObject({
    token_endpoint_auth_method: 'none',
    scope: 'cms:read offline_access',
  })
  await expect(
    clients.registerClient({
      ...input,
      redirect_uris: ['https://evil.example/callback'],
    })
  ).rejects.toThrow()
  await expect(
    clients.registerClient({ ...input, scope: 'cms:write' })
  ).rejects.toThrow()
  await expect(
    clients.registerClient({
      ...input,
      token_endpoint_auth_method: 'client_secret_post',
    })
  ).rejects.toThrow()
})

test('MCP is disabled by default and fails closed outside cms', () => {
  expect(readMcpConfig({}).enabled).toBe(false)
  expect(() =>
    readMcpConfig({ MCP_ENABLED: 'true', ACCESS_CONTROL_STRATEGY: 'gql' })
  ).toThrow()
  expect(() => readMcpConfig({ MCP_ENABLED: 'true' })).toThrow()
})
