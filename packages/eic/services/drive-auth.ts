import type { Request, Response } from 'express'
import type { KeystoneContext } from '@keystone-6/core/types'
import Iron from '@hapi/iron'
import * as cookie from 'cookie'
import { CodeChallengeMethod } from 'google-auth-library'
import config from '../config'
import { hash, randomToken } from '../mcp/crypto'
import { PostgresStore, Store } from '../mcp/store'
import { ToolError } from '../mcp/errors'
import { publishingRole } from '../mcp/drafts'
import {
  computePkceCodeChallenge,
  createOAuth2Client,
  createOAuthStatePayload,
  exchangeGoogleCredentials,
  isGoogleOAuthConfigured,
  OAUTH_STATE_TTL_MS,
  sealOAuthState,
  timingSafeEqualString,
  unsealOAuthState,
} from './google-oauth'

const scope = 'https://www.googleapis.com/auth/drive.readonly'
const stateName = '__Secure-eic-drive-state'
const grantName = '__Secure-eic-drive'
const stateOptions = {
  path: '/api/auth/google/callback',
  secure: true,
  httpOnly: true,
  sameSite: 'lax' as const,
}
const grantOptions = {
  ...stateOptions,
  path: '/api/editor-assistant',
  sameSite: 'strict' as const,
}
function binding(req: Request, userId: string) {
  const session = cookie.parse(req.headers.cookie || '')['keystonejs-session']
  if (!session) throw new ToolError('GOOGLE_REQUIRED')
  return hash(JSON.stringify(['drive', userId, session]))
}
function callbackUrl() {
  const url = new URL(
    config.googleOAuth.redirectUri || '/api/auth/google/callback',
    process.env.MCP_OAUTH_ISSUER
  )
  if (
    url.origin !== process.env.MCP_OAUTH_ISSUER ||
    url.pathname !== stateOptions.path
  )
    throw new ToolError('DRIVE_CONFIG')
  return url.href
}
export async function startDrive(
  req: Request,
  res: Response,
  user: { id: string; email: string }
) {
  if (!isGoogleOAuthConfigured()) throw new ToolError('DRIVE_CONFIG')
  const state = createOAuthStatePayload()
  state.state = 'drive.' + state.state
  state.returnTo = '/' + binding(req, user.id)
  const url = createOAuth2Client(callbackUrl()).generateAuthUrl({
    scope: ['openid', 'email', scope],
    access_type: 'online',
    login_hint: user.email,
    state: state.state,
    code_challenge: computePkceCodeChallenge(state.codeVerifier),
    code_challenge_method: CodeChallengeMethod.S256,
    ...({ nonce: state.nonce } as Record<string, string>),
  })
  res.append(
    'Set-Cookie',
    cookie.serialize(
      stateName,
      await sealOAuthState(state, config.session.secret),
      { ...stateOptions, maxAge: OAUTH_STATE_TTL_MS / 1000 }
    )
  )
  return { url }
}
function grantKey(req: Request, id: string, handle: string) {
  return 'drive:' + hash(binding(req, id) + ':' + handle)
}
export async function finishDrive(
  req: Request,
  res: Response,
  common: KeystoneContext
) {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.type('text/plain')
  res.append(
    'Set-Cookie',
    cookie.serialize(stateName, '', { ...stateOptions, maxAge: 0 })
  )
  try {
    const sealed = cookie.parse(req.headers.cookie || '')[stateName]
    const state = await unsealOAuthState(sealed, config.session.secret)
    const session = (await common.withRequest(req, res)).session
    if (
      !state ||
      process.env.MCP_ENABLED !== 'true' ||
      session?.authProvider !== 'google' ||
      session.listKey !== 'User' ||
      !publishingRole(session.data.role) ||
      !state.state.startsWith('drive.') ||
      typeof req.query.state !== 'string' ||
      !timingSafeEqualString(req.query.state, state.state) ||
      state.returnTo !== '/' + binding(req, session.itemId) ||
      typeof req.query.code !== 'string' ||
      req.query.error
    )
      throw Error()
    const redirectUri = callbackUrl()
    const { identity, tokens } = await exchangeGoogleCredentials({
      oauth2Client: createOAuth2Client(redirectUri),
      code: req.query.code,
      redirectUri,
      expectedClientId: config.googleOAuth.clientId,
      statePayload: state,
    })
    if (
      identity.email !== session.data.email.trim().toLowerCase() ||
      !tokens.access_token ||
      !tokens.scope?.split(' ').includes(scope)
    )
      throw Error()
    const ttl = Math.min(
      3600000,
      (tokens.expiry_date || 0) - Date.now() - 30000
    )
    if (ttl <= 0) throw Error()
    const handle = randomToken()
    const store = new PostgresStore(common.prisma)
    const key = grantKey(req, session.itemId, handle)
    const payload = await Iron.seal(
      { key, email: identity.email, token: tokens.access_token },
      config.session.secret,
      { ...Iron.defaults, ttl }
    )
    await store.put(
      key,
      'drive-grant',
      { sealed: payload },
      new Date(Date.now() + ttl)
    )
    res.append(
      'Set-Cookie',
      cookie.serialize(grantName, handle, {
        ...grantOptions,
        maxAge: Math.floor(ttl / 1000),
      })
    )
    res.send(
      'Google 雲端硬碟已連線。請關閉此分頁，回到編輯助手按「重新整理」。'
    )
  } catch {
    res
      .status(403)
      .send(
        '未完成雲端硬碟授權。請返回編輯助手，使用與 CMS 相同的 Google 帳號並允許唯讀存取。'
      )
  }
}
export async function driveToken(
  req: Request,
  res: Response,
  user: { id: string; email: string },
  store: Store,
  disconnect = false
) {
  const handle = cookie.parse(req.headers.cookie || '')[grantName]
  if (disconnect)
    res.append(
      'Set-Cookie',
      cookie.serialize(grantName, '', { ...grantOptions, maxAge: 0 })
    )
  if (!handle) return null
  const key = grantKey(req, user.id, handle)
  if (disconnect) {
    await store.consume(key)
    return null
  }
  const record = await store.get<{ sealed: string }>(key)
  if (!record || record.consumedAt || record.expiresAt.getTime() <= Date.now())
    return null
  try {
    const data = (await Iron.unseal(
      record.payload.sealed,
      config.session.secret,
      Iron.defaults
    )) as { key: string; email: string; token: string }
    return data.key === key && data.email === user.email ? data.token : null
  } catch {
    return null
  }
}
