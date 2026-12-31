import express from 'express'
import { connectionGuide } from './connection-guide'
import { assistantPath, registerAssistant } from './assistant'
import * as cookie from 'cookie'
import type { KeystoneContext } from '@keystone-6/core/types'
import { authorizationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js'
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js'
import { clientRegistrationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/register.js'
import { revocationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/revoke.js'
import {
  OAuthError,
  InvalidClientError,
  InvalidRequestError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { readMcpConfig, McpConfig, supportedScopes } from './config'
import { clientRedirectAllowed, isLoopbackRedirect } from './clients'
import { hash, equal, sign, randomToken, escapeHtml as esc } from './crypto'
import { PostgresStore, Store } from './store'
import {
  McpProvider,
  Transaction,
  Grant,
  McpUser,
  active,
  validUser,
} from './provider'
import { createMcpServer } from './tools'
import type { DraftRunner } from './drafts'
import { browserHandoff } from './browser-handoff'

type Handler = (
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) => Promise<unknown>
const wrap =
  (handler: Handler): express.RequestHandler =>
  (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next)
  }
const flowCookie = '__Host-eic-mcp-flow'
const manageCookie = '__Host-eic-mcp-manage'
const getCookie = (req: express.Request, key: string) =>
  cookie.parse(req.headers.cookie || '')[key] || ''
function scalar(value: unknown): string {
  if (typeof value !== 'string' || value.length > 4096)
    throw new InvalidRequestError('Invalid parameter')
  return value
}
function page(
  res: express.Response,
  title: string,
  body: string,
  images = false
) {
  // no-referrer makes browser form POSTs send Origin: null, including to this
  // same origin. Preserve the origin for our CSRF check while still suppressing
  // Referer on cross-origin navigation. API and redirect responses keep the
  // router's no-referrer policy.
  res.setHeader('Referrer-Policy', 'same-origin')
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" +
      (images ? "; img-src 'self'" : '')
  )
  res.setHeader('X-Frame-Options', 'DENY')
  res
    .type('html')
    .send(
      `<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(
        title
      )}</title><style>body{font:17px/1.7 system-ui;max-width:680px;margin:60px auto;padding:24px;color:#172a24}button{padding:10px 20px;margin:8px 8px 8px 0;cursor:pointer}code{overflow-wrap:anywhere}section{border-bottom:1px solid #ddd;padding:20px 0}</style><h1>${esc(
        title
      )}</h1>${body}</html>`
    )
}
function hidden(name: string, value: string) {
  return `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`
}

export function oauthMetadata(config: McpConfig) {
  return {
    issuer: config.issuer,
    authorization_endpoint: `${config.issuer}/mcp-auth/authorize`,
    token_endpoint: `${config.issuer}/mcp-auth/token`,
    revocation_endpoint: `${config.issuer}/mcp-auth/revoke`,
    ...(config.dcr
      ? { registration_endpoint: `${config.issuer}/mcp-auth/register` }
      : {}),
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: supportedScopes(config),
    token_endpoint_auth_methods_supported: [
      'none',
      'client_secret_basic',
      'client_secret_post',
    ],
    revocation_endpoint_auth_methods_supported: [
      'none',
      'client_secret_basic',
      'client_secret_post',
    ],
    client_id_metadata_document_supported: config.cimd.length > 0,
    authorization_response_iss_parameter_supported: true,
  }
}

// SDK v1 accepts post secrets. Normalize Basic and hash verified secrets at the boundary;
// the SDK and database see only hashes, never plaintext credentials. No method downgrade.
export function clientAuthentication(
  provider: McpProvider
): express.RequestHandler {
  return wrap(async (req, _res, next) => {
    const body = req.body
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new InvalidRequestError('Form body required')
    if (body.client_assertion || body.client_assertion_type)
      throw new InvalidClientError('Unsupported client authentication')
    let id: string, secret: string | undefined, method: string
    if (req.headers.authorization) {
      if (
        body.client_secret !== undefined ||
        body.client_id !== undefined ||
        !/^Basic [A-Za-z0-9+/]+={0,2}$/.test(req.headers.authorization)
      )
        throw new InvalidClientError('Ambiguous client credentials')
      const raw = Buffer.from(
          req.headers.authorization.slice(6),
          'base64'
        ).toString('utf8'),
        index = raw.indexOf(':')
      if (index < 1) throw new InvalidClientError('Invalid Basic credentials')
      try {
        id = decodeURIComponent(raw.slice(0, index).replace(/\+/g, ' '))
        secret = decodeURIComponent(raw.slice(index + 1).replace(/\+/g, ' '))
      } catch {
        throw new InvalidClientError('Invalid Basic encoding')
      }
      method = 'client_secret_basic'
    } else {
      id = scalar(body.client_id)
      method = body.client_secret === undefined ? 'none' : 'client_secret_post'
      secret =
        body.client_secret === undefined
          ? undefined
          : scalar(body.client_secret)
    }
    const client = await provider.clientsStore.getClient(id)
    if (
      !client ||
      (client.token_endpoint_auth_method || 'none') !== method ||
      (method !== 'none' &&
        (!secret || !equal(hash(secret), client.client_secret || '')))
    ) {
      throw new InvalidClientError('Invalid client credentials')
    }
    req.body.client_id = id
    if (secret !== undefined) req.body.client_secret = hash(secret)
    delete req.headers.authorization
    next()
  })
}

export function registerMcpRoutes(
  app: express.Express,
  common: KeystoneContext,
  config = readMcpConfig(),
  injected?: {
    store: Store
    loadUser: (id: string) => Promise<McpUser | null>
    provider?: McpProvider
  },
  draftRunner?: DraftRunner
) {
  if (!config.enabled) return
  const store = injected?.store || new PostgresStore(common.prisma)
  const loadUser =
    injected?.loadUser ||
    (async (id: string): Promise<McpUser | null> => {
      if (!/^[1-9][0-9]*$/.test(id)) return null
      const row = await common.prisma.User.findUnique({
        where: { id: Number(id) },
        select: { id: true, name: true, email: true, role: true },
      })
      return row
        ? { ...row, id: String(row.id), email: row.email.trim().toLowerCase() }
        : null
    })
  const provider =
    injected?.provider || new McpProvider(store, config, loadUser)
  const connectScopes = supportedScopes(config)
    .filter((scope) => scope !== 'offline_access')
    .join(' ')
  const metadataUrl = `${config.issuer}/.well-known/oauth-protected-resource/mcp`
  const paths = [
    assistantPath,
    '/mcp',
    '/mcp-auth',
    '/mcp-connections',
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-authorization-server',
  ]
  const router = express.Router()
  app.use((req, res, next) => {
    if (!paths.some((p) => req.path === p || req.path.startsWith(`${p}/`)))
      return next()
    return router(req, res, next)
  })
  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (req.headers.host !== new URL(config.issuer).host) {
      res.status(403).json({ error: 'invalid_host' })
      return
    }
    const origin = req.get('origin')
    const trustedOrigin =
      !!origin && (origin === config.issuer || config.origins.includes(origin))
    // OAuth starts with cross-site browser navigation, including form POSTs.
    // Redirect chains may carry Origin: null. These two browser entry points
    // must reach client/redirect/PKCE and flow-cookie validation, without
    // granting cross-origin JavaScript access to their responses.
    const path = req.path.replace(/\/$/, '')
    const browserEntry =
      (path === '/mcp-auth/authorize' &&
        (req.method === 'GET' ||
          (req.method === 'POST' &&
            req.is('application/x-www-form-urlencoded')))) ||
      (path === '/mcp-auth/continue' && req.method === 'GET')
    if (origin && !trustedOrigin && !browserEntry) {
      res.status(403).json({ error: 'invalid_origin' })
      return
    }
    if (trustedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type, MCP-Protocol-Version, Mcp-Session-Id, Mcp-Method, Mcp-Name, Accept'
      )
      res.setHeader(
        'Access-Control-Expose-Headers',
        'WWW-Authenticate, MCP-Protocol-Version, Mcp-Session-Id'
      )
    }
    if (req.method === 'OPTIONS') {
      res.setHeader(
        'Access-Control-Allow-Methods',
        'GET, POST, DELETE, OPTIONS'
      )
      res.sendStatus(204)
      return
    }
    next()
  })
  registerAssistant(router, common, { config, store, draftRunner }, loadUser)
  // Mounted before Keystone's broad 50 MB parser.
  router.use(
    '/mcp-auth',
    express.urlencoded({ extended: false, limit: '16kb', parameterLimit: 25 }),
    express.json({ limit: '16kb' })
  )
  router.use(
    '/mcp-connections',
    express.urlencoded({ extended: false, limit: '16kb', parameterLimit: 10 })
  )
  const resourceMetadata = {
    resource: config.resource,
    authorization_servers: [config.issuer],
    scopes_supported: supportedScopes(config).filter(
      (scope) => scope !== 'offline_access'
    ),
    bearer_methods_supported: ['header'],
    resource_name: 'EIC CMS',
  }
  router.get(
    [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
    ],
    (_req, res) => res.json(resourceMetadata)
  )
  router.get('/.well-known/oauth-authorization-server', (_req, res) =>
    res.json(oauthMetadata(config))
  )
  const rate = (group: string, max: number): express.RequestHandler =>
    wrap(async (req, res, next) => {
      if (
        !(await store.rate(
          `rate:${group}:${hash(
            req.ip || req.socket.remoteAddress || 'unknown'
          )}`,
          max,
          900
        ))
      ) {
        res.setHeader('Retry-After', '900')
        res.status(429).json({ error: 'too_many_requests' })
        return
      }
      next()
    })
  router.use('/mcp-auth', rate('oauth', 300))
  router.use(
    '/mcp-auth/authorize',
    (req, res, next) => {
      // SDK v1 error redirects do not append RFC 9207 iss; add it consistently.
      const redirect = res.redirect.bind(res)
      res.redirect = ((statusOrUrl: number | string, target?: string) => {
        let url =
          typeof statusOrUrl === 'string' ? statusOrUrl : (target as string)
        if (url.startsWith('https://') || isLoopbackRedirect(url)) {
          const parsed = new URL(url)
          parsed.searchParams.set('iss', config.issuer)
          // Preserve valid state even when the SDK rejects another authorize field.
          const state =
            req.method === 'POST' ? req.body?.state : req.query.state
          if (
            typeof state === 'string' &&
            state.length <= 2048 &&
            parsed.searchParams.has('error')
          )
            parsed.searchParams.set('state', state)
          url = parsed.href
        }
        return redirect(
          typeof statusOrUrl === 'number' ? statusOrUrl : 302,
          url
        )
      }) as typeof res.redirect
      next()
    },
    authorizationHandler({ provider, rateLimit: false }) as never
  )

  function formOnly(
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) {
    if (req.method === 'POST' && !req.is('application/x-www-form-urlencoded')) {
      res.status(415).json({ error: 'invalid_request' })
      return
    }
    next()
  }
  const clientAuth = clientAuthentication(provider)
  router.use(
    '/mcp-auth/token',
    formOnly,
    clientAuth,
    (req, _res, next) => {
      if (
        req.body.grant_type === 'authorization_code' &&
        (typeof req.body.code_verifier !== 'string' ||
          !/^[A-Za-z0-9._~-]{43,128}$/.test(req.body.code_verifier))
      )
        return next(new InvalidRequestError('Invalid code_verifier'))
      next()
    },
    tokenHandler({ provider, rateLimit: false }) as never
  )
  router.use(
    '/mcp-auth/revoke',
    formOnly,
    clientAuth,
    revocationHandler({ provider, rateLimit: false }) as never
  )
  if (config.dcr)
    router.use(
      '/mcp-auth/register',
      rate('register', 30),
      (req, res, next) => {
        if (req.method === 'POST' && !req.is('application/json')) {
          res.sendStatus(415)
          return
        }
        next()
      },
      clientRegistrationHandler({
        clientsStore: provider.clientsStore,
        rateLimit: false,
      }) as never
    )

  async function userFor(req: express.Request, res: express.Response) {
    const context = await common.withRequest(req, res)
    const id = context.session?.itemId
    const user = id ? await loadUser(String(id)) : null
    return validUser(user) ? user : null
  }
  async function flow(req: express.Request, id: string) {
    const key = `transaction:${hash(id)}`,
      row = await store.get<Transaction>(key)
    if (
      !active(row) ||
      !equal(row.payload.browserHash, hash(getCookie(req, flowCookie)))
    )
      throw new InvalidRequestError(
        'Login request expired; reconnect your MCP client'
      )
    const client = await provider.clientsStore.getClient(row.payload.clientId)
    if (!client || !clientRedirectAllowed(client, row.payload.redirectUri))
      throw new InvalidClientError('Client no longer available')
    return { key, row, client }
  }
  function csrf(req: express.Request, id: string) {
    return sign(config.secret, `flow:${id}:${getCookie(req, flowCookie)}`)
  }
  function checkForm(req: express.Request, expected: string) {
    if (
      req.get('origin') !== config.issuer ||
      !equal(scalar(req.body.csrf), expected)
    )
      throw new InvalidRequestError('Invalid form origin or CSRF token')
  }
  router.get(
    '/mcp-auth/continue',
    wrap(async (req, res) => {
      const id = scalar(req.query.transaction),
        { row, client, key } = await flow(req, id)
      const user = await userFor(req, res)
      if (row.payload.userId && row.payload.userId !== user?.id)
        throw new InvalidRequestError('Account changed; restart authorization')
      if (user) await store.update(key, { ...row.payload, userId: user.id })
      const scopes = [
        '讀取你有權限查看的 CMS 內容。',
        row.payload.scopes.includes('cms:ai')
          ? '可呼叫 AI／相似度服務，可能產生費用；可讀內容可能傳送給既有 AI 服務。'
          : '',
        row.payload.scopes.includes('cms:write')
          ? '可代表你新增與修改草稿、上傳照片、維護圖說與標籤、三層分類、作者及地點；共用資料變更會影響其他文章。實際操作依你的 CMS 角色權限；發布另需 cms:publish，不包含刪除。'
          : '',
        row.payload.scopes.includes('cms:publish')
          ? '另可修改已發布文章、立即發布與排程發布，會影響前台公開內容。排程會在到期時重新檢查你的 CMS 權限，不依賴此連線持續登入。'
          : '',
        row.payload.scopes.includes('offline_access')
          ? `可維持連線最多 ${Math.floor(config.refreshTtl / 86400)} 天。`
          : '',
      ]
        .filter(Boolean)
        .join(' ')
      const description = `<p>應用程式：<strong>${esc(
        client.client_name || client.client_id
      )}</strong></p><p>Client：<code>${esc(
        client.client_id
      )}</code></p><p>回呼位置：<code>${esc(
        row.payload.redirectUri
      )}</code></p><p>${scopes}</p>`
      page(
        res,
        '連接 EIC CMS',
        description +
          (user
            ? `<p>登入帳號：${esc(user.email)}</p>`
            : '<p>請先使用已加入 CMS 的 Google 帳號登入。</p>') +
          `<form method="post" action="${
            user ? '/mcp-auth/consent' : '/mcp-auth/login'
          }">${hidden('transaction', id)}${hidden(
            'csrf',
            csrf(req, id)
          )}<button name="decision" value="allow">${
            user ? '允許連線' : '繼續以 Google 登入'
          }</button><button name="decision" value="deny">取消</button></form>`
      )
    })
  )
  const respondToClient = (
    res: express.Response,
    transaction: Transaction,
    values: Record<string, string>
  ) => {
    const url = new URL(transaction.redirectUri)
    for (const [key, value] of Object.entries({
      ...values,
      iss: config.issuer,
      ...(transaction.state !== undefined ? { state: transaction.state } : {}),
    }))
      url.searchParams.set(key, value)
    browserHandoff(res, url.href)
  }
  router.post(
    '/mcp-auth/login',
    wrap(async (req, res) => {
      const id = scalar(req.body.transaction),
        { row, key } = await flow(req, id)
      checkForm(req, csrf(req, id))
      if (req.body.decision === 'deny') {
        await store.consume(key)
        respondToClient(res, row.payload, { error: 'access_denied' })
        return
      }
      if (req.body.decision !== 'allow')
        throw new InvalidRequestError('Invalid decision')
      const from = `/mcp-auth/continue?transaction=${encodeURIComponent(id)}`
      browserHandoff(
        res,
        `/api/auth/google/start?from=${encodeURIComponent(from)}`
      )
    })
  )
  router.post(
    '/mcp-auth/consent',
    wrap(async (req, res) => {
      const id = scalar(req.body.transaction),
        { key, row } = await flow(req, id)
      checkForm(req, csrf(req, id))
      const user = await userFor(req, res)
      if (!user || row.payload.userId !== user.id)
        throw new InvalidRequestError('Account changed; restart authorization')
      if (!['allow', 'deny'].includes(req.body.decision))
        throw new InvalidRequestError('Invalid decision')
      const code = randomToken()
      await store.transaction(async (tx) => {
        if (!(await tx.consume(key)))
          throw new InvalidRequestError('Authorization already completed')
        if (req.body.decision === 'allow')
          await tx.put(
            `code:${hash(code)}`,
            'code',
            { ...row.payload, userId: user.id, email: user.email },
            new Date(Date.now() + 60000)
          )
      })
      res.clearCookie(flowCookie, {
        secure: true,
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
      })
      respondToClient(
        res,
        row.payload,
        req.body.decision === 'allow' ? { code } : { error: 'access_denied' }
      )
    })
  )

  router.use(
    '/mcp-connections/guide',
    wrap(async (req, res, next) => {
      if (!(await userFor(req, res))) {
        res.sendStatus(403)
        return
      }
      next()
    }),
    express.static('mcp/guide', { index: false, redirect: false })
  )
  router.get(
    '/mcp-connections',
    wrap(async (req, res) => {
      const user = await userFor(req, res)
      if (!user) {
        res.redirect('/api/auth/google/start?from=%2Fmcp-connections')
        return
      }
      const grants = (await store.grants<Grant>(user.id)).filter(
        (row) => !row.payload.revoked
      )
      if (!grants.length && !(await store.hasGrantHistory(user.id))) {
        page(
          res,
          '我的 MCP 連線',
          `<p>${esc(user.email)}</p>${connectionGuide(
            config.resource,
            req.query.guide
          )}<p><a href="/">返回 CMS</a></p>`,
          true
        )
        return
      }
      const nonce = randomToken(),
        token = sign(config.secret, `manage:${user.id}:${nonce}`)
      res.cookie(manageCookie, nonce, {
        secure: true,
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        maxAge: 600000,
      })
      const sections = grants
        .map(
          (row) =>
            `<section><strong>${esc(row.payload.clientName)}</strong><p>${esc(
              row.payload.createdAt
            )} — ${esc(
              row.expiresAt.toISOString()
            )}</p><form method="post">${hidden('csrf', token)}${hidden(
              'grant',
              row.key
            )}<button>撤銷此連線</button></form></section>`
        )
        .join('')
      page(
        res,
        '我的 MCP 連線',
        `<p>${esc(
          user.email
        )}</p><p>顯示最近 100 筆有效連線；撤銷全部會包含未顯示的連線。</p>${
          sections || '<p>目前沒有有效連線。</p>'
        }<form method="post">${hidden('csrf', token)}${hidden(
          'grant',
          'all'
        )}<button>撤銷我的所有 MCP 連線</button></form><p><a href="/">返回 CMS</a></p>`
      )
    })
  )
  router.post(
    '/mcp-connections',
    wrap(async (req, res) => {
      const user = await userFor(req, res),
        nonce = getCookie(req, manageCookie)
      if (!user || !nonce) throw new InvalidRequestError('Login required')
      checkForm(req, sign(config.secret, `manage:${user.id}:${nonce}`))
      const key = scalar(req.body.grant)
      if (key === 'all') {
        await store.revokeAll(user.id)
        res.redirect(303, '/mcp-connections')
        return
      }
      const grants = [await store.get<Grant>(key)]
      for (const row of grants)
        if (row?.kind === 'grant')
          await store.transaction(async (tx) => {
            const current = await tx.get<Grant>(row.key, true)
            if (current?.payload.userId === user.id)
              await tx.update(current.key, {
                ...current.payload,
                revoked: true,
              })
          })
      res.redirect(303, '/mcp-connections')
    })
  )

  router.all(
    '/mcp',
    rate('mcp', 1500),
    wrap(async (req, res) => {
      const raw = req.headers.authorization
      const token =
        typeof raw === 'string' && /^Bearer [A-Za-z0-9_-]{43}$/i.test(raw)
          ? raw.slice(7)
          : ''
      let identity
      try {
        identity = await provider.identity(token)
      } catch (error) {
        if (!(error instanceof OAuthError)) throw error
        res.setHeader(
          'WWW-Authenticate',
          `Bearer resource_metadata="${metadataUrl}", scope="${connectScopes}", error="invalid_token", error_description="Connect to EIC CMS to continue"`
        )
        res.status(401).json({ error: 'invalid_token' })
        return
      }
      if (!identity.scopes.includes('cms:read')) {
        res.setHeader(
          'WWW-Authenticate',
          `Bearer resource_metadata="${metadataUrl}", scope="cms:read", error="insufficient_scope"`
        )
        res.status(403).json({ error: 'insufficient_scope' })
        return
      }
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST')
        res.sendStatus(405)
        return
      }
      // Authenticate before allocating upload buffers. Only writers receive the
      // larger envelope; every other method remains capped at 256 KiB.
      let bodyBytes = 0
      const canUpload =
        config.writeEnabled &&
        identity.scopes.includes('cms:write') &&
        ['admin', 'moderator', 'editor'].includes(identity.user.role)
      await new Promise<void>((resolve, reject) => {
        express.json({
          limit: canUpload ? '7mb' : '256kb',
          verify: (_req, _res, buffer) => {
            bodyBytes = buffer.length
          },
        })(req, res, (error) => (error ? reject(error) : resolve()))
      })
      if (
        bodyBytes > 256 * 1024 &&
        !(
          canUpload &&
          req.body?.method === 'tools/call' &&
          req.body?.params?.name === 'upload_photo'
        )
      ) {
        res.status(413).json({ error: 'request_too_large' })
        return
      }
      // Start from the shared, request-free context; do not pass client-controlled HTTP
      // body.query into Post's legacy GraphQL/UI access heuristics.
      const context = common.withSession({
        listKey: 'User',
        itemId: identity.user.id,
        data: identity.user,
      })
      const server = createMcpServer(context, identity, config.secret, {
        config,
        store,
        draftRunner,
      })
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      })
      const close = () => {
        void transport.close()
        void server.close()
      }
      res.on('close', close)
      await server.connect(transport)
      await transport.handleRequest(req, res, req.body)
    })
  )
  router.use((_req, res) => {
    res.status(404).json({ error: 'not_found' })
  })
  router.use(
    (
      error: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      void _next // Express requires the fourth argument for error middleware.
      if (res.headersSent) {
        res.end()
        return
      }
      if (error instanceof OAuthError) {
        res
          .status(error instanceof InvalidClientError ? 401 : 400)
          .json(error.toResponseObject())
        return
      }
      const status = (error as { status?: number })?.status
      res.status(status === 413 ? 413 : status === 400 ? 400 : 500).json({
        error:
          status === 413
            ? 'request_too_large'
            : status === 400
            ? 'invalid_request'
            : 'server_error',
      })
      console.warn('[MCP error]', { status: res.statusCode })
    }
  )
}
