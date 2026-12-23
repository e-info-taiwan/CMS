/* eslint-env jest, node */
/* eslint-disable @typescript-eslint/no-var-requires */
jest.mock('../environment-variables', () => ({
  __esModule: true,
  default: {
    featureToggle: {
      tagVector: true,
      postVector: true,
      postIdeaSuggestions: true,
      photoVector: true,
    },
    tagEmbedding: { similarityCheck: { enabled: true } },
  },
}))

const express = require('express')
const http = require('http')
const { Duplex } = require('stream')
const { registerMcpRoutes } = require('./index')
const { McpProvider } = require('./provider')
const { ClientStore } = require('./clients')
const { hash, challenge, randomToken } = require('./crypto')
const { MemoryStore, config } = require('./test-helpers')
const { browserHandoff } = require('./browser-handoff')

// Exercise real Express/SDK middleware without opening a listening socket.
function request(app, method, url, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new Duplex({
      read() {
        /* The test pushes request input below. */
      },
      write(_data, _encoding, done) {
        done()
      },
    })
    Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' })
    const req = new http.IncomingMessage(socket)
    req.method = method
    req.url = url
    req.complete = true
    req.headers = { host: 'cms.example.org', ...headers }
    const raw =
      body === undefined
        ? ''
        : typeof body === 'string'
        ? body
        : JSON.stringify(body)
    if (body !== undefined)
      req.headers['content-length'] = String(Buffer.byteLength(raw))
    req.rawHeaders = Object.entries(req.headers).flatMap(([key, value]) => [
      key,
      String(value),
    ])
    const res = new http.ServerResponse(req)
    res.assignSocket(socket)
    const chunks = [],
      write = res.write.bind(res),
      end = res.end.bind(res)
    res.write = (data, ...args) => {
      if (data) chunks.push(Buffer.from(data))
      return write(data, ...args)
    }
    res.end = (data, ...args) => {
      if (data) chunks.push(Buffer.from(data))
      return end(data, ...args)
    }
    res.on('finish', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      let json
      try {
        json = JSON.parse(text)
      } catch {
        /* HTML/empty responses are expected. */
      }
      resolve({ status: res.statusCode, headers: res.getHeaders(), text, json })
      socket.destroy()
    })
    res.on('error', reject)
    app.handle(req, res)
    req.push(raw)
    req.push(null)
  })
}
// Read the browser handoff as a browser would (HTML attributes are escaped).
function handoffTarget(response) {
  expect(response.status).toBe(200)
  expect(response.headers.location).toBeUndefined()
  expect(response.headers['cache-control']).toBe('no-store')
  expect(response.headers['referrer-policy']).toBe('no-referrer')
  expect(response.headers['content-security-policy']).toContain(
    "form-action 'none'"
  )
  const target = response.text.match(/<a href="([^"]+)" rel="noreferrer">/)[1]
  expect(response.text).toContain(
    `http-equiv="refresh" content="0;url=${target}"`
  )
  return target
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}
function setup(override = {}, draftRunner) {
  const app = express(),
    store = new MemoryStore(),
    conf = { ...config, ...override }
  const user = {
    id: '1',
    name: 'Editor',
    email: 'editor@example.org',
    role: 'editor',
  }
  const context = { query: { Post: { findMany: jest.fn(async () => []) } } }
  const common = {
    withRequest: async (req) => ({
      session: req.headers.cookie?.includes('cms-test-session=valid')
        ? { itemId: '1' }
        : undefined,
    }),
    withSession: jest.fn((session) => ({ ...context, session })),
  }
  const provider = new McpProvider(store, conf, async () => user)
  registerMcpRoutes(
    app,
    common,
    conf,
    {
      store,
      loadUser: async () => user,
      provider,
    },
    draftRunner
  )
  app.use((_req, res) => res.sendStatus(404))
  return { app, store, provider, common, conf }
}
async function mint(f, scopes = ['cms:read', 'offline_access']) {
  const code = randomToken(),
    verifier = randomToken()
  await f.store.put(
    `code:${hash(code)}`,
    'code',
    {
      clientId: 'test-client',
      redirectUri: config.redirects[1],
      resource: config.resource,
      userId: '1',
      email: 'editor@example.org',
      scopes,
      codeChallenge: challenge(verifier),
    },
    new Date(Date.now() + 60000)
  )
  const token = await request(f.app, 'POST', '/mcp-auth/token', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: 'test-client',
      code,
      code_verifier: verifier,
      redirect_uri: config.redirects[1],
      resource: config.resource,
    }).toString(),
  })
  expect(token.status).toBe(200)
  return token.json
}

test('discovery has both paths and correct CIMD/DCR/PKCE metadata; unauthenticated MCP returns HTTP 401', async () => {
  const f = setup()
  const a = await request(
    f.app,
    'GET',
    '/.well-known/oauth-protected-resource/mcp'
  )
  const b = await request(f.app, 'GET', '/.well-known/oauth-protected-resource')
  expect(a.json).toEqual(b.json)
  expect(a.json.resource).toBe(config.resource)
  const meta = await request(
    f.app,
    'GET',
    '/.well-known/oauth-authorization-server'
  )
  expect(meta.json.code_challenge_methods_supported).toEqual(['S256'])
  expect(meta.json.token_endpoint_auth_methods_supported).toContain('none')
  const denied = await request(f.app, 'POST', '/mcp', {
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    headers: {
      'content-type': 'application/json',
      cookie: 'cms-test-session=valid',
    },
  })
  expect(denied.status).toBe(401)
  expect(denied.headers['www-authenticate']).toContain('resource_metadata=')
})

test('actual SDK code exchange, refresh, revoke and stateless tools work over HTTP', async () => {
  const f = setup(),
    token = await mint(f)
  const headers = {
    authorization: `Bearer ${token.access_token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': '2025-11-25',
  }
  const listed = await request(f.app, 'POST', '/mcp', {
    headers,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  })
  expect(listed.status).toBe(200)
  expect(listed.json.result.tools).toHaveLength(12)
  expect(listed.json.result.tools[0]._meta.securitySchemes[0].type).toBe(
    'oauth2'
  )
  const called = await request(f.app, 'POST', '/mcp', {
    headers,
    body: {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'get_current_user', arguments: {} },
    },
  })
  expect(called.json.result.structuredContent.id).toBe('1')
  const refreshed = await request(f.app, 'POST', '/mcp-auth/token', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: 'test-client',
      grant_type: 'refresh_token',
      refresh_token: token.refresh_token,
    }).toString(),
  })
  expect(refreshed.status).toBe(200)
  expect(refreshed.json.refresh_token).not.toBe(token.refresh_token)
  const revoked = await request(f.app, 'POST', '/mcp-auth/revoke', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: 'test-client',
      token: refreshed.json.access_token,
    }).toString(),
  })
  expect(revoked.status).toBe(200)
  expect(
    (
      await request(f.app, 'POST', '/mcp', {
        headers,
        body: { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      })
    ).status
  ).toBe(401)
})

test('DCR is JSON-only and scoped; token endpoint requires form encoding', async () => {
  const f = setup()
  const registered = await request(f.app, 'POST', '/mcp-auth/register', {
    headers: { 'content-type': 'application/json' },
    body: {
      redirect_uris: [config.redirects[0]],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      client_name: 'ChatGPT',
    },
  })
  expect(registered.status).toBe(201)
  expect(registered.json.client_id).toMatch(/^eic_/)
  expect(registered.json.client_secret).toBeUndefined()
  expect(
    (
      await request(f.app, 'POST', '/mcp-auth/token', {
        headers: { 'content-type': 'application/json' },
        body: { client_id: 'test-client' },
      })
    ).status
  ).toBe(415)
})

test.each(['client_secret_basic', 'client_secret_post'])(
  'confidential %s works, missing secret does not downgrade',
  async (method) => {
    const secret = randomToken(),
      f = setup({
        clients: [
          {
            ...config.clients[0],
            token_endpoint_auth_method: method,
            client_secret_hash: hash(secret),
          },
        ],
      })
    const body = { grant_type: 'refresh_token', refresh_token: 'invalid' }
    const headers = { 'content-type': 'application/x-www-form-urlencoded' }
    if (method === 'client_secret_basic')
      headers.authorization =
        'Basic ' + Buffer.from('test-client:' + secret).toString('base64')
    else {
      body.client_id = 'test-client'
      body.client_secret = secret
    }
    const validClient = await request(f.app, 'POST', '/mcp-auth/token', {
      headers,
      body: new URLSearchParams(body).toString(),
    })
    expect(validClient.json.error).toBe('invalid_grant')
    const missing = await request(f.app, 'POST', '/mcp-auth/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'client_id=test-client&grant_type=refresh_token&refresh_token=invalid',
    })
    expect(missing.json.error).toBe('invalid_client')
  }
)

test('authorization binds browser, consent CSRF, user and issuer, and gives code only once', async () => {
  const f = setup(),
    verifier = randomToken()
  const query = new URLSearchParams({
    client_id: 'test-client',
    response_type: 'code',
    redirect_uri: config.redirects[1],
    resource: config.resource,
    code_challenge: challenge(verifier),
    code_challenge_method: 'S256',
    scope: 'cms:read offline_access',
    state: 'original-state',
  })
  const authorized = await request(f.app, 'GET', '/mcp-auth/authorize?' + query)
  expect(authorized.status).toBe(302)
  const flowCookie = [authorized.headers['set-cookie']].flat()[0].split(';')[0]
  const headers = { cookie: flowCookie + '; cms-test-session=valid' }
  const consent = await request(f.app, 'GET', authorized.headers.location, {
    headers,
  })
  expect(consent.status).toBe(200)
  expect(consent.headers['referrer-policy']).toBe('same-origin')
  const transaction = consent.text.match(
    /name="transaction" value="([^"]+)"/
  )[1]
  const csrf = consent.text.match(/name="csrf" value="([^"]+)"/)[1]
  const body = new URLSearchParams({
    transaction,
    csrf,
    decision: 'allow',
  }).toString()
  const bad = await request(f.app, 'POST', '/mcp-auth/consent', {
    headers: {
      ...headers,
      origin: 'https://evil.example',
      'content-type': 'application/x-www-form-urlencoded',
    },
    body,
  })
  expect(bad.status).toBe(403)
  const goodHeaders = {
    ...headers,
    origin: config.issuer,
    'content-type': 'application/x-www-form-urlencoded',
  }
  const good = await request(f.app, 'POST', '/mcp-auth/consent', {
    headers: goodHeaders,
    body,
  })
  const redirect = new URL(handoffTarget(good))
  expect(redirect.searchParams.get('iss')).toBe(config.issuer)
  expect(redirect.searchParams.get('state')).toBe('original-state')
  expect(redirect.searchParams.get('code')).toBeTruthy()
  expect(
    (
      await request(f.app, 'POST', '/mcp-auth/consent', {
        headers: goodHeaders,
        body,
      })
    ).status
  ).toBe(400)
})

test.each([false, true])(
  'cancelling authorization hands off access_denied without issuing a code (signed in: %s)',
  async (signedIn) => {
    const f = setup()
    const query = new URLSearchParams({
      client_id: 'test-client',
      response_type: 'code',
      redirect_uri: config.redirects[1],
      resource: config.resource,
      code_challenge: challenge(randomToken()),
      code_challenge_method: 'S256',
      state: 'state with & < > " quotes',
    })
    const entry = await request(f.app, 'GET', '/mcp-auth/authorize?' + query)
    const cookie =
      [entry.headers['set-cookie']].flat()[0].split(';')[0] +
      (signedIn ? '; cms-test-session=valid' : '')
    const form = await request(f.app, 'GET', entry.headers.location, {
      headers: { cookie },
    })
    const route = signedIn ? '/mcp-auth/consent' : '/mcp-auth/login'
    const body = new URLSearchParams({
      transaction: form.text.match(/name="transaction" value="([^"]+)"/)[1],
      csrf: form.text.match(/name="csrf" value="([^"]+)"/)[1],
      decision: 'deny',
    }).toString()
    const options = {
      headers: {
        cookie,
        origin: config.issuer,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body,
    }
    const result = await request(f.app, 'POST', route, options)
    const callback = new URL(handoffTarget(result))
    expect(callback.origin + callback.pathname).toBe(config.redirects[1])
    expect(callback.searchParams.get('error')).toBe('access_denied')
    expect(callback.searchParams.get('code')).toBeNull()
    expect(callback.searchParams.get('state')).toBe(query.get('state'))
    expect(callback.searchParams.get('iss')).toBe(config.issuer)
    expect((await request(f.app, 'POST', route, options)).status).toBe(400)
  }
)

test('browser handoff escapes target attributes and preserves URL delimiters', async () => {
  const app = express()
  const target =
    'https://client.example/callback?code=test&state="<tag>\'quoted'
  app.get('/handoff', (_req, res) => browserHandoff(res, target))
  const response = await request(app, 'GET', '/handoff')
  expect(handoffTarget(response)).toBe(target)
  expect(response.text).not.toContain('<tag>')
  expect(response.text).not.toContain('<script')
  expect(response.headers['x-frame-options']).toBe('DENY')
  expect(response.headers['content-security-policy']).toContain(
    "default-src 'none'"
  )
})

test.each([
  ['https://chatgpt.com/oauth/codex/client.json', '127.0.0.1'],
  ['https://chatgpt.com/oauth/codex/client.json', 'localhost'],
  ['https://claude.ai/oauth/claude-code-client-metadata', '127.0.0.1'],
  ['https://claude.ai/oauth/claude-code-client-metadata', 'localhost'],
])(
  'native CIMD %s at %s completes authorization, consent and token exchange with an ephemeral port',
  async (id, host) => {
    const f = setup({ cimd: [id] })
    f.provider.clientsStore = new ClientStore(f.store, f.conf, async () => ({
      client_id: id,
      application_type: 'native',
      redirect_uris: ['http://127.0.0.1/callback', 'http://localhost/callback'],
      token_endpoint_auth_method: 'none',
    }))
    const verifier = randomToken()
    const callback = `http://${host}:60512/callback`
    const query = new URLSearchParams({
      client_id: id,
      response_type: 'code',
      redirect_uri: callback,
      resource: config.resource,
      code_challenge: challenge(verifier),
      code_challenge_method: 'S256',
      scope: 'cms:read offline_access',
      state: 'native-state',
    })
    const entry = await request(f.app, 'GET', '/mcp-auth/authorize?' + query)
    expect(entry.status).toBe(302)
    const cookie = [entry.headers['set-cookie']].flat()[0].split(';')[0]
    const login = await request(f.app, 'GET', entry.headers.location, {
      headers: { cookie },
    })
    expect(login.status).toBe(200)
    expect(login.text).toContain('action="/mcp-auth/login"')
    const headers = { cookie: cookie + '; cms-test-session=valid' }
    const consent = await request(f.app, 'GET', entry.headers.location, {
      headers,
    })
    expect(consent.status).toBe(200)
    const approved = await request(f.app, 'POST', '/mcp-auth/consent', {
      headers: {
        ...headers,
        origin: config.issuer,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        transaction: consent.text.match(
          /name="transaction" value="([^"]+)"/
        )[1],
        csrf: consent.text.match(/name="csrf" value="([^"]+)"/)[1],
        decision: 'allow',
      }).toString(),
    })
    const redirect = new URL(handoffTarget(approved))
    expect(redirect.origin + redirect.pathname).toBe(callback)
    expect(redirect.searchParams.get('iss')).toBe(config.issuer)
    expect(redirect.searchParams.get('state')).toBe('native-state')
    const params = {
      grant_type: 'authorization_code',
      client_id: id,
      code: redirect.searchParams.get('code'),
      code_verifier: verifier,
      redirect_uri: callback,
      resource: config.resource,
    }
    const exchange = (changes) =>
      request(f.app, 'POST', '/mcp-auth/token', {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...params, ...changes }).toString(),
      })
    // Port relaxation is only for registration: the issued code binds the exact callback.
    expect(
      (await exchange({ redirect_uri: `http://${host}:60513/callback` })).json
        .error
    ).toBe('invalid_grant')
    expect((await exchange({ code_verifier: randomToken() })).status).toBe(400)
    const token = await exchange({})
    expect(token.status).toBe(200)
    expect(token.json.refresh_token).toBeTruthy()
    const listed = await request(f.app, 'POST', '/mcp', {
      headers: {
        authorization: `Bearer ${token.json.access_token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
      },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    })
    expect(listed.status).toBe(200)
    expect(listed.json.result.tools.length).toBeGreaterThan(0)
    query.set('response_type', 'token')
    const rejected = await request(f.app, 'GET', '/mcp-auth/authorize?' + query)
    expect(new URL(rejected.headers.location).searchParams.get('iss')).toBe(
      config.issuer
    )
  }
)

test.each(['CIMD', 'DCR'])(
  'Claude hosted %s completes discovery, consent, refresh and tool calls',
  async (mode) => {
    const metadataId = 'https://claude.ai/oauth/mcp-oauth-client-metadata'
    const callback = 'https://claude.ai/api/mcp/auth_callback'
    const f = setup(
      { cimd: [metadataId], writeEnabled: true, aiEnabled: true },
      jest.fn()
    )
    // Shape verified against Anthropic's published metadata on 2026-12-23.
    f.provider.clientsStore = new ClientStore(f.store, f.conf, async () => ({
      client_id: metadataId,
      client_name: 'Claude',
      client_uri: 'https://claude.ai',
      redirect_uris: [callback],
      token_endpoint_auth_method: 'none',
      grant_types: [
        'authorization_code',
        'refresh_token',
        'urn:ietf:params:oauth:grant-type:jwt-bearer',
      ],
      response_types: ['code'],
    }))
    const unauthenticated = await request(f.app, 'POST', '/mcp', {
      headers: { 'content-type': 'application/json' },
      body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    })
    expect(unauthenticated.status).toBe(401)
    const challengeHeader = unauthenticated.headers['www-authenticate']
    const resourceUrl = new URL(
      challengeHeader.match(/resource_metadata="([^"]+)"/)[1]
    )
    const resource = await request(f.app, 'GET', resourceUrl.pathname)
    expect(resource.json.resource).toBe(config.resource)
    expect(resource.json.authorization_servers).toEqual([config.issuer])
    const discovery = await request(
      f.app,
      'GET',
      '/.well-known/oauth-authorization-server'
    )
    expect(discovery.json.client_id_metadata_document_supported).toBe(true)
    expect(discovery.json.token_endpoint_auth_methods_supported).toContain(
      'none'
    )
    expect(discovery.json.code_challenge_methods_supported).toContain('S256')
    expect(discovery.json.scopes_supported).toContain('offline_access')
    // Claude appends offline_access to the resource scopes when the AS advertises it.
    const scopes =
      challengeHeader.match(/scope="([^"]+)"/)[1] + ' offline_access'
    let clientId = metadataId
    if (mode === 'DCR') {
      const registered = await request(
        f.app,
        'POST',
        new URL(discovery.json.registration_endpoint).pathname,
        {
          headers: { 'content-type': 'application/json' },
          body: {
            client_name: 'Claude',
            redirect_uris: [callback],
            token_endpoint_auth_method: 'none',
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            scope: scopes,
          },
        }
      )
      expect(registered.status).toBe(201)
      expect(registered.json.client_secret).toBeUndefined()
      clientId = registered.json.client_id
    }
    expect(
      (await f.provider.clientsStore.getClient(clientId)).grant_types
    ).toEqual(['authorization_code', 'refresh_token'])
    const verifier = randomToken()
    const entry = await request(
      f.app,
      'GET',
      '/mcp-auth/authorize?' +
        new URLSearchParams({
          client_id: clientId,
          response_type: 'code',
          redirect_uri: callback,
          resource: config.resource,
          code_challenge: challenge(verifier),
          code_challenge_method: 'S256',
          scope: scopes,
          state: 'claude-state',
        }),
      { headers: { origin: 'https://claude.ai' } }
    )
    expect(entry.status).toBe(302)
    const cookie =
      [entry.headers['set-cookie']].flat()[0].split(';')[0] +
      '; cms-test-session=valid'
    const consent = await request(f.app, 'GET', entry.headers.location, {
      headers: { cookie },
    })
    expect(consent.status).toBe(200)
    expect(consent.headers['referrer-policy']).toBe('same-origin')
    const approved = await request(f.app, 'POST', '/mcp-auth/consent', {
      headers: {
        cookie,
        origin: config.issuer,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        transaction: consent.text.match(
          /name="transaction" value="([^"]+)"/
        )[1],
        csrf: consent.text.match(/name="csrf" value="([^"]+)"/)[1],
        decision: 'allow',
      }).toString(),
    })
    const redirect = new URL(handoffTarget(approved))
    expect(redirect.origin + redirect.pathname).toBe(callback)
    expect(redirect.searchParams.get('state')).toBe('claude-state')
    expect(redirect.searchParams.get('iss')).toBe(config.issuer)
    const tokenRequest = (params) =>
      request(f.app, 'POST', '/mcp-auth/token', {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          ...params,
        }).toString(),
      })
    const token = await tokenRequest({
      grant_type: 'authorization_code',
      code: redirect.searchParams.get('code'),
      code_verifier: verifier,
      redirect_uri: callback,
      resource: config.resource,
    })
    expect(token.status).toBe(200)
    expect(token.json.expires_in).toBe(900)
    const rpc = (access, method, params) =>
      request(f.app, 'POST', '/mcp', {
        headers: {
          authorization: `Bearer ${access}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-11-25',
        },
        body: { jsonrpc: '2.0', id: 1, method, params },
      })
    const initialized = await rpc(token.json.access_token, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'claude-test', version: '1' },
    })
    expect(initialized.json.result.capabilities.tools).toBeDefined()
    const listed = await rpc(token.json.access_token, 'tools/list')
    const names = listed.json.result.tools.map((tool) => tool.name)
    expect(names).toContain('get_current_user')
    expect(names).toContain('upload_photo')
    expect(names).toContain('update_post')
    expect(names).toContain('publish_post')
    const called = await rpc(token.json.access_token, 'tools/call', {
      name: 'get_current_user',
      arguments: {},
    })
    expect(called.json.result.structuredContent.id).toBe('1')
    const refreshed = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: token.json.refresh_token,
    })
    expect(refreshed.status).toBe(200)
    expect(refreshed.json.refresh_token).not.toBe(token.json.refresh_token)
    expect((await rpc(refreshed.json.access_token, 'tools/list')).status).toBe(
      200
    )
    const revoked = await request(f.app, 'POST', '/mcp-auth/revoke', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        token: refreshed.json.refresh_token,
      }).toString(),
    })
    expect(revoked.status).toBe(200)
    expect((await rpc(refreshed.json.access_token, 'tools/list')).status).toBe(
      401
    )
    expect(
      (
        await tokenRequest({
          grant_type: 'refresh_token',
          refresh_token: refreshed.json.refresh_token,
        })
      ).json.error
    ).toBe('invalid_grant')
  }
)

test('invalid authorize response includes iss only after redirect validation; disabled routes remain absent', async () => {
  const f = setup()
  const query = new URLSearchParams({
    client_id: 'test-client',
    redirect_uri: config.redirects[1],
    response_type: 'token',
    state: 'test',
  })
  const failed = await request(f.app, 'GET', '/mcp-auth/authorize?' + query)
  expect(new URL(failed.headers.location).searchParams.get('iss')).toBe(
    config.issuer
  )
  expect(new URL(failed.headers.location).searchParams.get('state')).toBe(
    'test'
  )
  query.set('redirect_uri', 'https://evil.example/callback')
  const unsafe = await request(f.app, 'GET', '/mcp-auth/authorize?' + query)
  expect(unsafe.status).toBe(400)
  expect(unsafe.headers.location).toBeUndefined()
  expect(
    (
      await request(
        setup({ enabled: false }).app,
        'GET',
        '/.well-known/oauth-authorization-server'
      )
    ).status
  ).toBe(404)
})

test.each([
  ['GET', 'https://chatgpt.com'],
  ['GET', 'https://claude.ai'],
  ['GET', 'null'],
  ['POST', 'https://chatgpt.com'],
  ['POST', 'null'],
])(
  'OAuth %s browser entry accepts %s without allowing CORS or bypassing consent',
  async (method, origin) => {
    const f = setup()
    const query = new URLSearchParams({
      client_id: 'test-client',
      response_type: 'code',
      redirect_uri: config.redirects[1],
      resource: config.resource,
      code_challenge: challenge(randomToken()),
      code_challenge_method: 'S256',
      scope: 'cms:read',
      state: 'cross-site-test',
    }).toString()
    const authorization = await request(
      f.app,
      method,
      '/mcp-auth/authorize' + (method === 'GET' ? '?' + query : ''),
      {
        headers: {
          origin,
          'content-type': 'application/x-www-form-urlencoded',
        },
        ...(method === 'POST' ? { body: query } : {}),
      }
    )
    expect(authorization.status).toBe(302)
    expect(authorization.headers['access-control-allow-origin']).toBeUndefined()
    const cookie = [authorization.headers['set-cookie']].flat()[0].split(';')[0]
    const headers = {
      cookie: cookie + '; cms-test-session=valid',
      origin: 'null',
    }
    const consent = await request(
      f.app,
      'GET',
      authorization.headers.location,
      { headers }
    )
    expect(consent.status).toBe(200)
    expect(consent.headers['referrer-policy']).toBe('same-origin')
    expect(consent.headers['access-control-allow-origin']).toBeUndefined()
    expect(consent.headers['content-security-policy']).toContain(
      "frame-ancestors 'none'"
    )
    const transaction = consent.text.match(
      /name="transaction" value="([^"]+)"/
    )[1]
    const csrf = consent.text.match(/name="csrf" value="([^"]+)"/)[1]
    const body = new URLSearchParams({
      transaction,
      csrf,
      decision: 'allow',
    }).toString()
    for (const path of [
      '/mcp-auth/login',
      '/mcp-auth/consent',
      '/mcp-connections',
    ]) {
      const denied = await request(f.app, 'POST', path, {
        headers: {
          ...headers,
          origin,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body,
      })
      expect(denied.status).toBe(403)
      expect(denied.json.error).toBe('invalid_origin')
    }
    const sameOriginHeaders = {
      ...headers,
      origin: config.issuer,
      'content-type': 'application/x-www-form-urlencoded',
    }
    const badCsrf = await request(f.app, 'POST', '/mcp-auth/consent', {
      headers: sameOriginHeaders,
      body: new URLSearchParams({
        transaction,
        csrf: 'wrong',
        decision: 'allow',
      }).toString(),
    })
    expect(badCsrf.status).toBe(400)
    const allowed = await request(f.app, 'POST', '/mcp-auth/consent', {
      headers: sameOriginHeaders,
      body,
    })
    const redirect = new URL(handoffTarget(allowed))
    expect(redirect.origin + redirect.pathname).toBe(config.redirects[1])
    expect(redirect.searchParams.get('code')).toBeTruthy()
    expect(redirect.searchParams.get('state')).toBe('cross-site-test')
  }
)

test('cross-origin OAuth entries still reject invalid clients, redirects and flow cookies', async () => {
  const f = setup()
  const params = new URLSearchParams({
    client_id: 'unknown-client',
    response_type: 'code',
    redirect_uri: 'https://evil.example/callback',
    resource: config.resource,
    code_challenge: challenge(randomToken()),
    code_challenge_method: 'S256',
  })
  for (const client of ['unknown-client', 'test-client']) {
    params.set('client_id', client)
    const result = await request(
      f.app,
      'GET',
      '/mcp-auth/authorize?' + params,
      { headers: { origin: 'null' } }
    )
    expect(result.status).toBe(400)
    expect(result.headers.location).toBeUndefined()
    expect(result.headers['access-control-allow-origin']).toBeUndefined()
  }
  const missingCookie = await request(
    f.app,
    'GET',
    '/mcp-auth/continue?transaction=not-a-flow',
    { headers: { origin: 'null' } }
  )
  expect(missingCookie.status).toBe(400)
  for (const path of [
    '/mcp',
    '/mcp-auth/token',
    '/mcp-auth/register',
    '/mcp-auth/revoke',
    '/mcp-auth/authorize/nested',
  ]) {
    const denied = await request(f.app, 'POST', path, {
      headers: { origin: 'null' },
    })
    expect(denied.status).toBe(403)
    expect(denied.json.error).toBe('invalid_origin')
  }
  const preflight = await request(f.app, 'OPTIONS', '/mcp-auth/authorize', {
    headers: { origin: 'https://chatgpt.com' },
  })
  expect(preflight.status).toBe(403)
})

test('canonical host, origin and request size are enforced before executing MCP tools', async () => {
  const f = setup()
  expect(
    (
      await request(f.app, 'GET', '/.well-known/oauth-authorization-server', {
        headers: {
          host: 'evil.example',
          'x-forwarded-host': 'cms.example.org',
        },
      })
    ).status
  ).toBe(403)
  expect(
    (
      await request(f.app, 'POST', '/mcp', {
        headers: { origin: 'https://evil.example' },
      })
    ).status
  ).toBe(403)
  expect(
    (
      await request(f.app, 'POST', '/mcp', {
        headers: { 'content-type': 'application/json' },
        body: { huge: 'x'.repeat(256 * 1024) },
      })
    ).status
  ).toBe(401)
  expect(f.common.withSession).not.toHaveBeenCalled()
})

test('login and connection management forms preserve same-origin Origin; null Origin remains rejected', async () => {
  const f = setup()
  const query = new URLSearchParams({
    client_id: 'test-client',
    response_type: 'code',
    redirect_uri: config.redirects[1],
    resource: config.resource,
    code_challenge: challenge(randomToken()),
    code_challenge_method: 'S256',
  })
  const entry = await request(f.app, 'GET', '/mcp-auth/authorize?' + query)
  expect(entry.headers['referrer-policy']).toBe('no-referrer')
  const cookie = [entry.headers['set-cookie']].flat()[0].split(';')[0]
  const login = await request(f.app, 'GET', entry.headers.location, {
    headers: { cookie },
  })
  expect(login.headers['referrer-policy']).toBe('same-origin')
  expect(login.text).toContain('action="/mcp-auth/login"')
  const body = new URLSearchParams({
    transaction: login.text.match(/name="transaction" value="([^"]+)"/)[1],
    csrf: login.text.match(/name="csrf" value="([^"]+)"/)[1],
    decision: 'allow',
  }).toString()
  const blocked = await request(f.app, 'POST', '/mcp-auth/login', {
    headers: {
      cookie,
      origin: 'null',
      'content-type': 'application/x-www-form-urlencoded',
    },
    body,
  })
  expect(blocked.status).toBe(403)
  const next = await request(f.app, 'POST', '/mcp-auth/login', {
    headers: {
      cookie,
      origin: config.issuer,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body,
  })
  expect(handoffTarget(next)).toMatch(/^\/api\/auth\/google\/start\?from=/)
  const management = await request(f.app, 'GET', '/mcp-connections', {
    headers: { cookie: 'cms-test-session=valid' },
  })
  expect(management.headers['referrer-policy']).toBe('same-origin')
  const metadata = await request(
    f.app,
    'GET',
    '/.well-known/oauth-authorization-server'
  )
  expect(metadata.headers['referrer-policy']).toBe('no-referrer')
})

test('HTTP/2 proxy preserves incoming authority only for enabled MCP routes', () => {
  const proxyHeaders = require('./proxy-headers'),
    previous = process.env.MCP_ENABLED
  try {
    process.env.MCP_ENABLED = 'true'
    const options = { headers: {} }
    proxyHeaders(
      {
        url: '/mcp',
        headers: {
          ':authority': 'cms.example.org',
          'x-forwarded-host': 'evil.example',
        },
      },
      options
    )
    expect(options.headers.host).toBe('cms.example.org')
    const other = { headers: {} }
    proxyHeaders(
      { url: '/api/graphql', headers: { host: 'cms.example.org' } },
      other
    )
    expect(other.headers.host).toBeUndefined()
    process.env.MCP_ENABLED = 'false'
    proxyHeaders({ url: '/mcp', headers: { host: 'cms.example.org' } }, other)
    expect(other.headers.host).toBeUndefined()
  } finally {
    if (previous === undefined) delete process.env.MCP_ENABLED
    else process.env.MCP_ENABLED = previous
  }
})

test('HTTP tools/list advertises granted editorial tools and keeps existing read-only grants restricted', async () => {
  const f = setup({ aiEnabled: true, writeEnabled: true }, jest.fn())
  const token = await mint(f, [
    'cms:read',
    'cms:ai',
    'cms:write',
    'offline_access',
  ])
  const headers = {
    authorization: `Bearer ${token.access_token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': '2025-11-25',
  }
  const response = await request(f.app, 'POST', '/mcp', {
    headers,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  })
  expect(response.status).toBe(200)
  expect(response.json.result.tools).toHaveLength(30)
  const write = response.json.result.tools.find(
    (tool) => tool.name === 'update_post_draft'
  )
  expect(write.annotations).toMatchObject({
    readOnlyHint: false,
    destructiveHint: true,
  })
  expect(write.securitySchemes[0].scopes).toEqual(['cms:read', 'cms:write'])
  expect(write.inputSchema.properties.changes.properties).toEqual(
    expect.objectContaining({
      contentBlocks: expect.any(Object),
      heroImageId: expect.any(Object),
      tagIds: expect.any(Object),
      categoryIds: expect.any(Object),
    })
  )
  expect(
    response.json.result.tools.find((tool) => tool.name === 'upload_photo')
      .inputSchema.required
  ).toEqual(
    expect.arrayContaining([
      'base64',
      'mimeType',
      'filename',
      'name',
      'idempotencyKey',
    ])
  )
  const old = await mint(f)
  headers.authorization = `Bearer ${old.access_token}`
  const limited = await request(f.app, 'POST', '/mcp', {
    headers,
    body: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  })
  expect(limited.json.result.tools).toHaveLength(12)
  expect(
    limited.json.result.tools.find((tool) => tool.name === 'search_photos')
  ).toMatchObject({
    annotations: { readOnlyHint: true, destructiveHint: false },
    securitySchemes: [{ type: 'oauth2', scopes: ['cms:read'] }],
    inputSchema: {
      properties: {
        q: { type: 'string' },
        pageSize: { maximum: 50 },
        cursor: { type: 'string' },
      },
    },
  })
  const denied = await request(f.app, 'POST', '/mcp', {
    headers,
    body: {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'create_post_draft',
        arguments: { title: 'Forbidden', idempotencyKey: 'request-test-0001' },
      },
    },
  })
  expect(denied.json.result.isError).toBe(true)
  expect(denied.json.result.content[0].text).toBe('FORBIDDEN')
  const metadata = await request(
    f.app,
    'GET',
    '/.well-known/oauth-protected-resource/mcp'
  )
  expect(metadata.json.scopes_supported).toEqual([
    'cms:read',
    'cms:ai',
    'cms:write',
    'cms:publish',
  ])
})

test('large photo envelopes require authenticated writers; other MCP methods keep the small limit', async () => {
  const runner = jest.fn(async (_identity, action) =>
    action({ prisma: { $queryRawUnsafe: async () => [] } })
  )
  const f = setup({ writeEnabled: true }, runner)
  const token = await mint(f, ['cms:read', 'cms:write'])
  const headers = {
    authorization: `Bearer ${token.access_token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  }
  const body = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'upload_photo',
      arguments: {
        name: 'Photo',
        filename: 'photo.png',
        mimeType: 'image/png',
        base64: 'A'.repeat(400000),
        idempotencyKey: 'upload-test-0001',
      },
    },
  }
  const invalidImage = await request(f.app, 'POST', '/mcp', { headers, body })
  expect(invalidImage.status).toBe(200)
  expect(invalidImage.json.result.content[0].text).toBe('INVALID_IMAGE')
  expect(runner).toHaveBeenCalledTimes(1)
  expect(
    (
      await request(f.app, 'POST', '/mcp', {
        headers,
        body: {
          ...body,
          params: { ...body.params, name: 'create_post_draft' },
        },
      })
    ).status
  ).toBe(413)
  const readOnly = await mint(f)
  expect(
    (
      await request(f.app, 'POST', '/mcp', {
        headers: {
          ...headers,
          authorization: `Bearer ${readOnly.access_token}`,
        },
        body,
      })
    ).status
  ).toBe(413)
  expect(
    (
      await request(f.app, 'POST', '/mcp', {
        headers,
        body: { ...body, extra: 'A'.repeat(7 * 1024 * 1024) },
      })
    ).status
  ).toBe(413)
  expect(runner).toHaveBeenCalledTimes(1)
})

test('HTTP publishing requires explicit scope, advertises public effects, and dispatches an actual versioned transition', async () => {
  const { postVersion } = require('./drafts')
  const post = {
    id: '1',
    title: 'Ready',
    state: 'draft',
    publishTime: '2026-01-01T00:00:00Z',
  }
  const updateOne = jest.fn(async ({ data }) => Object.assign(post, data))
  const runner = jest.fn(async (_identity, action) =>
    action({
      prisma: {
        $queryRawUnsafe: async () => [],
        $executeRawUnsafe: async () => 1,
      },
      query: { Post: { findMany: async () => [post] } },
      db: { Post: { updateOne } },
    })
  )
  const f = setup({ aiEnabled: true, writeEnabled: true }, runner)
  const old = await mint(f, ['cms:read', 'cms:write', 'cms:ai'])
  const headers = {
    authorization: `Bearer ${old.access_token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  }
  const body = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'publish_post',
      arguments: {
        postId: '1',
        expectedVersion: postVersion(post),
        idempotencyKey: 'publish-http-0001',
      },
    },
  }
  expect(
    (await request(f.app, 'POST', '/mcp', { headers, body })).json.result
      .content[0].text
  ).toBe('FORBIDDEN')
  expect(runner).not.toHaveBeenCalled()
  const token = await mint(f, [
    'cms:read',
    'cms:write',
    'cms:ai',
    'cms:publish',
  ])
  headers.authorization = `Bearer ${token.access_token}`
  const listed = await request(f.app, 'POST', '/mcp', {
    headers,
    body: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  })
  expect(listed.json.result.tools).toHaveLength(33)
  for (const name of ['update_post', 'publish_post', 'schedule_post']) {
    const tool = listed.json.result.tools.find((tool) => tool.name === name)
    expect(tool.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    })
    expect(tool.securitySchemes[0].scopes).toEqual([
      'cms:read',
      'cms:write',
      'cms:publish',
    ])
  }
  const result = await request(f.app, 'POST', '/mcp', { headers, body })
  expect(result.json.result.isError).not.toBe(true)
  expect(JSON.parse(result.json.result.content[0].text)).toMatchObject({
    id: '1',
    state: 'published',
  })
  expect(updateOne).toHaveBeenCalledTimes(1)
  expect(post.state).toBe('published')
})
