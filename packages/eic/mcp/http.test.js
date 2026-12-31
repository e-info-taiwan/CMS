/* eslint-env jest, node */
/* eslint-disable @typescript-eslint/no-var-requires */
jest.mock('../services/drive-auth', () => ({
  driveToken: jest.fn(),
  startDrive: async () => ({ url: 'https://accounts.google.com/' }),
}))
jest.mock('@google/genai', () => ({ GoogleGenAI: jest.fn() }))
jest.mock('../environment-variables', () => ({
  __esModule: true,
  default: {
    featureToggle: {
      tagVector: true,
      postVector: true,
      postIdeaSuggestions: true,
      photoVector: true,
    },
    tagEmbedding: {
      vertex: { model: 'test' },
      similarityCheck: { enabled: true },
    },
    postIdeaSuggestion: { maxDistance: 0.62, candidateLimit: 50 },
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
      // The in-memory socket has no network drain loop for streamed PNGs.
      writableHighWaterMark: 256 * 1024,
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
  return { app, store, provider, common, conf, context, user }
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
    const assistant = { headers: { host: 'localhost:3000' } }
    proxyHeaders(
      {
        url: '/api/editor-assistant',
        headers: {
          ':authority': 'cms.example.org',
          'x-forwarded-host': 'evil.example',
        },
      },
      assistant
    )
    expect(assistant.headers.host).toBe('cms.example.org')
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

describe('CMS editor assistant', () => {
  const draft = {
    title: '未儲存標題',
    brief: '引言',
    content: '尚未儲存的內文',
    tagIds: ['77'],
  }
  const prepare = {
    action: 'prepare',
    operation: 'publish_post',
    updatedAt: null,
  }
  const headers = { origin: config.issuer, 'content-type': 'application/json' }
  let f, post, runner, send
  beforeEach(() => {
    post = {
      id: '8',
      state: 'draft',
      title: '已儲存',
      content: '舊稿',
      tags: [],
    }
    runner = jest.fn(async (_identity, action) =>
      action({
        prisma: {
          $queryRawUnsafe: async () => [],
          $executeRawUnsafe: async () => 1,
        },
        query: { Post: { findMany: async () => [post] } },
        db: {
          Post: { updateOne: async ({ data }) => Object.assign(post, data) },
        },
      })
    )
    f = setup({ writeEnabled: true, aiEnabled: true }, runner)
    f.context.prisma = { $queryRawUnsafe: async () => [] }
    f.common.withRequest = async () => ({
      session: {
        itemId: '1',
        listKey: 'User',
        data: { email: f.user.email },
        authProvider: 'google',
      },
    })
    f.context.query.Post.findMany.mockResolvedValue([post])
    send = (body, extra = {}) =>
      request(f.app, 'POST', '/api/editor-assistant', {
        body: { postId: '8', ...body },
        headers: { ...headers, ...extra },
      })
  })
  describe('Gemini function calling', () => {
    const env = require('../environment-variables').default
    const { GoogleGenAI } = require('@google/genai')
    const ask = {
      postId: undefined,
      action: 'agent',
      instruction: '目前最新已經發表的文章是那篇',
    }
    const call = (name, args = {}) => ({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: { id: 'c1', name, args },
                thoughtSignature: 'opaque',
              },
            ],
          },
        },
      ],
    })
    let generateContent, old
    beforeEach(() => {
      old = env.ai
      env.ai = { gemini: { apiKey: 'test', model: 'test' } }
      generateContent = jest.fn()
      GoogleGenAI.mockImplementation(() => ({ models: { generateContent } }))
    })
    afterEach(() => {
      env.ai = old
    })
    test('streams authorized tool events before the answer without leaking arguments', async () => {
      generateContent
        .mockResolvedValueOnce(call('search_posts', { q: 'private query' }))
        .mockResolvedValueOnce({ text: '完成' })
      const res = await send(ask, { accept: 'application/x-ndjson' })
      expect(res.headers['content-type']).toContain('application/x-ndjson')
      const events = res.text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      expect(events).toMatchObject([
        { step: { name: 'search_posts', label: '搜尋文章', done: false } },
        { step: { name: 'search_posts', done: true, count: 1 } },
        { result: { answer: '完成' } },
      ])
      expect(res.text).not.toContain('private query')
    })
    test('stream returns a terminal error without announcing an unauthorized operation', async () => {
      generateContent.mockResolvedValueOnce(call('publish_post'))
      const res = await send(ask, { accept: 'application/x-ndjson' })
      expect(res.json).toEqual({ error: 'FORBIDDEN' })
      expect(runner).not.toHaveBeenCalled()
    })
    test('follow-up about an untagged post returns vector references, local time and progress', async () => {
      const publishTime = '2026-11-18T08:10:59.000Z'
      const articles = ['20', '21', '22'].map((id) => ({
        id,
        title: '文章' + id,
        publishTime,
      }))
      f.context.query.Post.findMany
        .mockResolvedValueOnce([{ id: '243179', tags: [] }])
        .mockResolvedValueOnce(articles)
      f.context.prisma.$queryRawUnsafe = jest.fn(async () =>
        articles.map(({ id }) => ({ postId: Number(id), distance: 0.2 }))
      )
      generateContent
        .mockResolvedValueOnce(
          call('find_related_posts', { postId: '243179', limit: 3 })
        )
        .mockResolvedValueOnce({ text: '**三篇相關文章**' })
      const history = [
        {
          question: ask.instruction,
          answer: '最新文章',
          references: [{ kind: 'post', id: '243179' }],
        },
      ]
      const res = await send(
        { ...ask, history, instruction: '幫我找三篇跟它相關的文章' },
        { accept: 'application/x-ndjson' }
      )
      const events = res.text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      expect(events[1].step).toMatchObject({
        name: 'find_related_posts',
        count: 3,
        done: true,
      })
      expect(events[2].result.references).toEqual(
        articles.map((a) => ({
          id: a.id,
          label: a.title,
          kind: 'post',
          date: publishTime,
          method: 'vector',
        }))
      )
      const response =
        generateContent.mock.calls[1][0].contents[2].parts[0].functionResponse
          .response
      expect(response.items[0].publishTime).toBe(
        '2026-11-18 16:10:59（台灣時間）'
      )
      expect(runner).not.toHaveBeenCalled()
    })
    test('homepage latest question dispatches an ACL-filtered search, passes Gemini the response and returns a source', async () => {
      const row = {
        id: '9',
        title: '最新一篇',
        state: 'published',
        publishTime: '2025-05-20T01:00:00.000Z',
      }
      f.context.query.Post.findMany.mockResolvedValue([row])
      generateContent
        .mockResolvedValueOnce(call('search_posts', { pageSize: 1 }))
        .mockResolvedValueOnce({ text: '最新一篇' })
      const result = await send(ask)
      expect(result.json).toEqual({
        answer: row.title,
        references: [
          { kind: 'post', id: '9', label: row.title, date: row.publishTime },
        ],
      })
      const options = f.context.query.Post.findMany.mock.calls[0][0]
      expect(options.orderBy).toEqual([{ publishTime: 'desc' }, { id: 'desc' }])
      expect(options.where.AND).toEqual(
        expect.arrayContaining([
          { createdBy: { id: { equals: '1' } } },
          { state: { equals: 'published' } },
          { publishTime: { lte: expect.any(String) } },
        ])
      )
      expect(options.take).toBe(2)
      const tools =
        generateContent.mock.calls[0][0].config.tools[0].functionDeclarations
      expect(tools.map((t) => t.name)).toEqual(
        expect.arrayContaining([
          'search_posts',
          'get_post',
          'search_photos',
          'get_current_user',
          'get_editorial_item',
        ])
      )
      expect(
        tools.some((t) =>
          /publish|schedule|update|upload|create|propose_edit/.test(t.name)
        )
      ).toBe(false)
      const contents = generateContent.mock.calls[1][0].contents
      expect(contents[1].parts[0].thoughtSignature).toBe('opaque')
      expect(contents[2].parts[0].functionResponse).toMatchObject({
        name: 'search_posts',
        id: 'c1',
        response: {
          items: [{ ...row, publishTime: '2025-05-20 09:00:00（台灣時間）' }],
        },
      })
      expect(runner).not.toHaveBeenCalled()
    })
    test('uses prior photo IDs, verifies the real photo, and only proposes a form change', async () => {
      f.context.query.Photo = {
        findOne: jest.fn(async () => ({ id: '9', name: '圖片九' })),
      }
      generateContent.mockResolvedValueOnce(
        call('propose_edit', { kind: 'hero', ids: ['9'] })
      )
      const history = [
        {
          question: '最新兩張圖',
          answer: '兩張圖',
          references: [
            { kind: 'photo', id: '10' },
            { kind: 'photo', id: '9' },
          ],
        },
      ]
      const result = await send({
        action: 'agent',
        instruction: '第二張改成首圖',
        draft,
        history,
      })
      expect(result.json.suggestion).toEqual({
        kind: 'hero',
        items: [{ id: '9', label: '圖片九' }],
      })
      expect(
        JSON.parse(generateContent.mock.calls[0][0].contents[0].parts[0].text)
      ).toMatchObject({ history, current: { ...draft, postId: '8' } })
      expect(f.context.query.Photo.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: '9' } })
      )
      expect(runner).not.toHaveBeenCalled()
    })
    test('only uses the active form when a tool reads that exact post', async () => {
      f.context.query.Tag = {
        findMany: async () => [{ id: '71', name: '未儲存' }],
      }
      generateContent
        .mockResolvedValueOnce(call('match_post_tags', { postId: '8' }))
        .mockResolvedValueOnce(call('match_post_tags', { postId: '9' }))
        .mockResolvedValueOnce({ text: '查詢完成' })
      const result = await send({
        action: 'agent',
        instruction: '比對兩篇的標籤',
        draft,
      })
      expect(result.json.answer).toBe('查詢完成')
      const parts = generateContent.mock.calls[2][0].contents
      expect(parts[2].parts[0].functionResponse.response.items[0].id).toBe('71')
      expect(parts[4].parts[0].functionResponse.response.items).toEqual([])
    })
    test('supports multiple tool rounds and fresh user permissions', async () => {
      generateContent
        .mockResolvedValueOnce(call('get_current_user'))
        .mockResolvedValueOnce(call('search_posts', { q: '河川' }))
        .mockResolvedValueOnce({ text: '查詢完成' })
      expect((await send(ask)).json.answer).toBe('查詢完成')
      expect(
        generateContent.mock.calls[2][0].contents[2].parts[0].functionResponse
          .response.role
      ).toBe('editor')
      expect(
        f.context.query.Post.findMany.mock.calls[0][0].where.AND
      ).toContainEqual({ title: { contains: '河川', mode: 'insensitive' } })
    })
    test.each([
      'publish_post',
      'schedule_post',
      'update_post',
      'create_post_draft',
      'upload_photo',
      'propose_edit',
      'unknown',
    ])('cannot execute %s on model instruction', async (name) => {
      generateContent.mockResolvedValueOnce(call(name))
      expect((await send(ask)).status).toBe(403)
      expect(runner).not.toHaveBeenCalled()
    })
    test('reauthorizes between model turns, even if the model requests a previously visible tool', async () => {
      generateContent.mockImplementationOnce(async () => {
        f.user.role = 'contributor'
        return call('search_posts')
      })
      expect((await send(ask)).status).toBe(403)
      expect(f.context.query.Post.findMany).not.toHaveBeenCalled()
    })
    test('rejects a loop, disabled AI, and a draft without a bound post', async () => {
      expect((await send({ ...ask, draft })).json.error).toBe(
        'INVALID_ARGUMENTS'
      )
      generateContent.mockResolvedValue(call('get_current_user'))
      expect((await send(ask)).json.error).toBe('AGENT_LIMIT')
      expect(generateContent).toHaveBeenCalledTimes(5)
      env.ai.gemini.apiKey = ''
      expect((await send(ask)).json.error).toBe('FEATURE_DISABLED')
    })
  })
  test('requires a same-origin Google session and rechecks current access', async () => {
    expect((await send({ action: 'status' })).json.publish).toBe(true)
    expect(
      (await send({ action: 'status' }, { origin: 'https://other.example' }))
        .status
    ).toBe(403)
    expect(
      (await send({ action: 'status' }, { authorization: 'Bearer invalid' }))
        .status
    ).toBe(403)
    f.context.query.Post.findMany.mockResolvedValueOnce([])
    expect((await send({ action: 'status' })).json.error).toBe('NOT_FOUND')
    f.user.role = 'contributor'
    expect((await send(prepare)).status).toBe(403)
    f.common.withRequest = async () => ({
      session: { itemId: '1', listKey: 'User', authProvider: 'password' },
    })
    expect((await send({ action: 'status' })).json.error).toBe(
      'GOOGLE_REQUIRED'
    )
    expect(runner).not.toHaveBeenCalled()
  })
  test('creates a separate draft and hero only after reviewing the signed conversation', async () => {
    const env = require('../environment-variables').default
    const { GoogleGenAI } = require('@google/genai')
    const generateContent = jest
      .fn()
      .mockResolvedValueOnce({
        text: JSON.stringify({ title: '新聞標題', briefText: '摘要' }),
      })
      .mockResolvedValueOnce({ text: JSON.stringify({ title: '短標' }) })
    GoogleGenAI.mockImplementation(() => ({ models: { generateContent } }))
    env.ai = { gemini: { apiKey: 'test', model: 'test' } }
    const { driveToken } = require('../services/drive-auth')
    const reader = jest.spyOn(require('../services/drive-reader'), 'readDrive')
    const image =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
    let text = '原文第一段\n第二段'
    reader.mockImplementation(async (token, { id }) =>
      id === 'abc'
        ? {
            item: { kind: 'doc', name: '採訪稿' },
            text,
            imported: {
              blocks: [{ type: 'paragraph', text }],
              uploads: [],
              warnings: [],
            },
          }
        : { image, item: { kind: 'image', name: '風景' } }
    )
    const instruction =
      '幫我用 google docs https://docs.google.com/document/d/abc/edit上的內容，建立一篇文章草稿，圖片使用https://drive.google.com/file/d/xyz/view?resourcekey=secret的圖片'
    const command = { postId: undefined, action: 'compose', instruction }
    const createOne = jest.fn(async () => ({ id: '10' }))
    const upload = jest.fn(async () => ({ id: '42' }))
    runner.mockImplementation(async (_, fn) =>
      fn({
        prisma: {
          $queryRawUnsafe: async () => [],
          $executeRawUnsafe: async () => 1,
        },
        query: {
          Post: { findMany: async () => [{ ...post, id: '10' }] },
          Photo: {
            findOne: async () => ({ id: '42' }),
            findMany: async () => [{ id: '42' }],
          },
        },
        db: { Photo: { createOne: upload }, Post: { createOne } },
      })
    )
    try {
      driveToken.mockResolvedValueOnce(null).mockResolvedValue('personal')
      expect((await send(command)).json.authorizationUrl).toBe(
        'https://accounts.google.com/'
      )
      expect(reader).not.toHaveBeenCalled()
      const preview = (await send(command)).json
      expect(preview).toMatchObject({
        image,
        ticket: {
          plan: {
            article: { title: '新聞標題', contentText: text },
            photo: { id: 'xyz', resourceKey: 'secret' },
          },
        },
      })
      expect(generateContent.mock.calls[0][0].contents).not.toContain('secret')
      const revised = (
        await send({
          ...command,
          instruction: '標題短一點',
          ticket: preview.ticket,
        })
      ).json
      expect(revised.ticket.plan.article.title).toBe('短標')
      const create = {
        action: 'create',
        postId: undefined,
        ticket: revised.ticket,
      }
      expect((await send({ ...create, postId: '8' })).json.error).toBe(
        'INVALID_CONFIRMATION'
      )
      text = '已改動'
      expect((await send(create)).json.error).toBe('SOURCE_CHANGED')
      text = '原文第一段\n第二段'
      f.user.role = 'contributor'
      expect((await send(create)).status).toBe(403)
      f.user.role = 'editor'
      expect(runner).not.toHaveBeenCalled()
      expect((await send(create)).json).toEqual({
        id: '10',
        state: 'draft',
        photoId: '42',
      })
      expect(upload).toHaveBeenCalledTimes(1)
      expect(createOne.mock.calls[0][0].data).toMatchObject({
        title: '短標',
        state: 'draft',
        heroImage: { connect: { id: '42' } },
      })
      expect(runner).toHaveBeenCalledTimes(1)
    } finally {
      delete env.ai
      reader.mockRestore()
    }
  })
  test.each([
    'https://docs.google.com.example.com/document/d/1',
    'https://drive.google.com/drive/folders/123',
    'https://docs.google.com/document/d/abc https://docs.google.com/document/d/def',
  ])('rejects unsupported or ambiguous links %s', async (instruction) => {
    expect((await send({ action: 'compose', instruction })).json.error).toBe(
      'INVALID_LINK'
    )
    expect(runner).not.toHaveBeenCalled()
  })
  test('imports Docs into a new post with CMS image IDs, and checks styles and bytes again before writing', async () => {
    const { driveToken } = require('../services/drive-auth')
    driveToken.mockResolvedValue('personal')
    const original = global.fetch
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
      'base64'
    )
    let bold = true,
      changedBytes = false,
      version = 0
    const photo = { id: '72', name: '林地', imageFile: { url: '/cms/72.png' } }
    const upload = jest.fn(async () => photo)
    const write = jest.fn(async () => ({ id: '55' }))
    runner.mockImplementation(async (_, fn) =>
      fn({
        prisma: {
          $queryRawUnsafe: async () => [],
          $executeRawUnsafe: async () => 1,
        },
        query: {
          Post: { findMany: async () => [{ ...post, id: '55' }] },
          Photo: { findOne: async () => photo, findMany: async () => [photo] },
        },
        db: { Photo: { createOne: upload }, Post: { createOne: write } },
      })
    )
    global.fetch = jest.fn(async (url) => {
      if (url.startsWith('https://www.googleapis.com/'))
        return Response.json({
          id: 'doc',
          name: '森林',
          mimeType: 'application/vnd.google-apps.document',
        })
      if (url.startsWith('https://docs.googleapis.com/'))
        return Response.json({
          tabs: [
            {
              documentTab: {
                inlineObjects: {
                  abc: {
                    inlineObjectProperties: {
                      embeddedObject: {
                        title: '林地',
                        imageProperties: {
                          contentUri:
                            'https://lh3.googleusercontent.com/private-' +
                            ++version,
                        },
                      },
                    },
                  },
                },
                body: {
                  content: [
                    {
                      paragraph: {
                        elements: [
                          { textRun: { content: '文字', textStyle: { bold } } },
                          { inlineObjectElement: { inlineObjectId: 'abc' } },
                          { textRun: { content: '圖說：林地\n' } },
                        ],
                      },
                    },
                    {
                      paragraph: {
                        elements: [
                          { inlineObjectElement: { inlineObjectId: 'abc' } },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          ],
        })
      return new Response(
        changedBytes ? Buffer.concat([png, Buffer.from([0])]) : png,
        { headers: { 'content-type': 'image/png' } }
      )
    })
    try {
      const preview = (
        await send({
          postId: undefined,
          action: 'compose',
          instruction: '匯入 https://docs.google.com/document/d/doc/edit',
        })
      ).json
      expect(preview.images).toHaveLength(1)
      expect(JSON.stringify(preview)).not.toContain('googleusercontent')
      expect(preview.blocks[1].caption).toBe('圖說：林地')
      const create = {
        action: 'create',
        ticket: preview.ticket,
        postId: undefined,
      }
      bold = false
      expect((await send(create)).json.error).toBe('SOURCE_CHANGED')
      bold = true
      changedBytes = true
      expect((await send(create)).json.error).toBe('SOURCE_CHANGED')
      expect(runner).not.toHaveBeenCalled()
      changedBytes = false
      expect((await send(create)).json).toEqual({ id: '55', state: 'draft' })
      expect(upload).toHaveBeenCalledTimes(1)
      expect(upload.mock.calls[0][0].data.description).toBe('圖說：林地')
      const { content, heroImage, state } = write.mock.calls[0][0].data
      expect(state).toBe('draft')
      expect(heroImage).toBeUndefined()
      expect(content.blocks[0].inlineStyleRanges[0].style).toBe('BOLD')
      expect(Object.values(content.entityMap).map((e) => e.data.id)).toEqual([
        '72',
        '72',
      ])
      expect(content.entityMap[1].data.desc).toBe('圖說：林地')
      expect(JSON.stringify(content)).not.toContain('googleusercontent')
    } finally {
      global.fetch = original
    }
  })
  test('Drive requests require live CMS access, disallow token injection and cannot execute writes', async () => {
    const body = { action: 'drive', query: { op: 'list' } }
    expect(
      (await send({ ...body, query: { op: 'list', access_token: 'fake' } }))
        .status
    ).toBe(400)
    expect(
      (await send({ ...body, query: { op: 'delete', id: '8' } })).status
    ).toBe(400)
    f.context.query.Post.findMany.mockResolvedValueOnce([])
    expect((await send(body)).json.error).toBe('NOT_FOUND')
    f.user.role = 'contributor'
    expect((await send(body)).status).toBe(403)
    expect(runner).not.toHaveBeenCalled()
  })
  test('uses unsaved tag IDs for related posts in the existing ACL-filtered search', async () => {
    const query = f.context.query.Post.findMany
    query
      .mockResolvedValueOnce([post])
      .mockResolvedValueOnce([post])
      .mockResolvedValueOnce([{ id: '4', title: '報導', tags: [{ id: '77' }] }])
    expect(
      (await send({ action: 'suggest', kind: 'related', draft })).json.items
    ).toEqual([{ id: '4', label: '報導' }])
    expect(query.mock.calls[2][0].where.AND).toEqual([
      { createdBy: { id: { equals: '1' } } },
      expect.objectContaining({ tags: { some: { id: { in: ['77'] } } } }),
    ])
    expect(runner).not.toHaveBeenCalled()
  })
  test('only sends snapshot text to Gemini and refuses model-proposed writes', async () => {
    const env = require('../environment-variables').default
    const { GoogleGenAI } = require('@google/genai')
    const generateContent = jest
      .fn()
      .mockResolvedValueOnce({
        text: JSON.stringify({ kind: 'summary', text: '草稿摘要' }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({ kind: 'publish_post', text: '發布' }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({ kind: 'related', text: '' }),
      })
    GoogleGenAI.mockImplementation(() => ({ models: { generateContent } }))
    env.ai = { gemini: { apiKey: 'test', model: 'test' } }
    try {
      const body = { action: 'suggest', kind: 'summary', draft }
      expect((await send(body)).json).toEqual({
        kind: 'summary',
        text: '草稿摘要',
      })
      expect(
        JSON.parse(generateContent.mock.calls[0][0].contents).article
      ).toEqual({
        title: draft.title,
        brief: draft.brief,
        content: draft.content,
      })
      const command = { ...body, kind: 'command', instruction: '發布' }
      expect((await send(command)).status).toBe(400)
      expect(
        (await send({ ...command, instruction: '推薦相關文章' })).json.kind
      ).toBe('related')
      expect(runner).not.toHaveBeenCalled()
    } finally {
      delete env.ai
    }
  })
  test('rejects arbitrary actions, stale previews and stale confirmations', async () => {
    expect((await send({ action: 'publish_post' })).status).toBe(400)
    expect(
      (await send({ ...prepare, updatedAt: '2026-01-01T00:00:00Z' })).status
    ).toBe(409)
    const { ticket } = (await send(prepare)).json
    expect(
      (await send({ action: 'confirm', ticket, postId: '9' })).json.error
    ).toBe('INVALID_CONFIRMATION')
    post.title = '外部變更'
    expect((await send({ action: 'confirm', ticket })).status).toBe(409)
    expect(runner).not.toHaveBeenCalled()
  })
  test.each(['publish_post', 'schedule_post'])(
    'only a valid one-time confirmation executes %s',
    async (operation) => {
      const options =
        operation === 'schedule_post'
          ? { publishTime: '2099-01-01T00:00:00.000Z' }
          : {}
      const { ticket } = (await send({ ...prepare, operation, ...options }))
        .json
      expect(runner).not.toHaveBeenCalled()
      const confirm = { action: 'confirm', ticket }
      expect((await send({ ...confirm, operation })).status).toBe(400)
      f.user.role = 'contributor'
      expect((await send(confirm)).status).toBe(403)
      f.user.role = 'editor'
      expect((await send(confirm)).json.state).toBe(
        operation === 'schedule_post' ? 'scheduled' : 'published'
      )
      expect((await send(confirm)).json.error).toBe('INVALID_CONFIRMATION')
      expect(runner).toHaveBeenCalledTimes(1)
    }
  )
})

describe('MCP connection guide', () => {
  const headers = { cookie: 'cms-test-session=valid' }
  test.each([
    ['', '新增 MCP 伺服器', 2],
    ['?guide=claude', 'Add custom connector', 3],
    ['?guide=other', '我想要裝自訂的 MCP 伺服器', 0],
  ])('first connection %s', async (query, label, count) => {
    const f = setup()
    await f.store.put(
      'another',
      'grant',
      { userId: '2' },
      new Date(Date.now() + 60000)
    )
    const result = await request(f.app, 'GET', '/mcp-connections' + query, {
      headers,
    })
    expect(result.status).toBe(200)
    expect(result.text).toContain(label)
    expect(result.text).toContain(config.resource)
    expect(result.text).not.toContain('撤銷我的所有')
    expect(result.headers['content-security-policy']).toContain(
      "img-src 'self'"
    )
    const images = [...result.text.matchAll(/<img [^>]*src="([^"]+)"/g)]
    expect(images).toHaveLength(count)
    for (const [, src] of images) {
      const image = await request(f.app, 'GET', src, { headers })
      expect(image.headers['content-type']).toBe('image/png')
      expect(image.status).toBe(200)
    }
  })
  test('requires sign-in for the guide and images', async () => {
    const f = setup()
    expect(
      (await request(f.app, 'GET', '/mcp-connections?guide=claude')).status
    ).toBe(302)
    expect(
      (await request(f.app, 'GET', '/mcp-connections/guide/chatgpt-add.png'))
        .status
    ).toBe(403)
  })
  test.each(['active', 'revoked', 'expired'])(
    'existing %s grant keeps management view',
    async (state) => {
      const f = setup()
      await f.store.put(
        'grant:1',
        'grant',
        {
          userId: '1',
          clientName: 'Client A',
          createdAt: new Date().toISOString(),
          revoked: state === 'revoked',
        },
        new Date(Date.now() + (state === 'expired' ? -60000 : 60000))
      )
      const result = await request(
        f.app,
        'GET',
        '/mcp-connections?guide=claude',
        { headers }
      )
      expect(result.text).not.toContain('第一次連線')
      expect(result.text).toContain(
        state === 'active' ? '撤銷此連線' : '目前沒有有效連線'
      )
    }
  )
})
