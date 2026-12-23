import type { Response } from 'express'
import type {
  OAuthClientInformationFull,
  OAuthTokens,
  OAuthTokenRevocationRequest,
} from '@modelcontextprotocol/sdk/shared/auth.js'
import type {
  OAuthServerProvider,
  AuthorizationParams,
} from '@modelcontextprotocol/sdk/server/auth/provider.js'
import {
  InvalidGrantError,
  InvalidTokenError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidRequestError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js'
import { McpConfig, supportedScopes } from './config'
import type { Store, Stored } from './store'
import { ClientStore, clientRedirectAllowed } from './clients'
import { hash, randomToken, equal, challenge } from './crypto'

export type McpUser = { id: string; name: string; email: string; role: string }
export type Grant = {
  userId: string
  email: string
  clientId: string
  clientName: string
  resource: string
  scopes: string[]
  revoked: boolean
  createdAt: string
}
export type Transaction = {
  clientId: string
  redirectUri: string
  resource: string
  scopes: string[]
  codeChallenge: string
  state?: string
  browserHash: string
  userId?: string
  csrfHash?: string
}
type Code = Transaction & { userId: string; email: string }
type Token = {
  grantKey: string
  clientId: string
  resource: string
  scopes: string[]
}
export type Identity = {
  user: McpUser
  scopes: string[]
  grantKey: string
  clientId: string
}
export const active = <T>(row: Stored<T> | null): row is Stored<T> =>
  Boolean(row && !row.consumedAt && row.expiresAt.getTime() > Date.now())
export const validUser = (user: McpUser | null): user is McpUser =>
  Boolean(
    user && ['admin', 'moderator', 'editor', 'contributor'].includes(user.role)
  )

export class McpProvider implements OAuthServerProvider {
  clientsStore: ClientStore
  constructor(
    public store: Store,
    public config: McpConfig,
    public loadUser: (id: string) => Promise<McpUser | null>,
    clients?: ClientStore
  ) {
    this.clientsStore = clients || new ClientStore(store, config)
  }
  resource(resource?: URL) {
    if (resource?.href !== this.config.resource)
      throw new InvalidTargetError('Invalid MCP resource')
  }
  scopes(scopes: string[]) {
    if (
      !scopes.includes('cms:read') ||
      scopes.some((s) => !supportedScopes(this.config).includes(s))
    ) {
      throw new InvalidScopeError('Requested scope is unavailable')
    }
  }
  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response
  ) {
    if (!clientRedirectAllowed(client, params.redirectUri))
      throw new InvalidRequestError('Unregistered redirect_uri')
    this.resource(params.resource)
    const scopes = params.scopes?.length
      ? [...new Set(params.scopes)]
      : supportedScopes(this.config).filter(
          (scope) => scope !== 'offline_access'
        )
    this.scopes(scopes)
    if (
      !/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge) ||
      (params.state?.length || 0) > 2048
    ) {
      throw new InvalidRequestError('Invalid PKCE challenge or state')
    }
    const id = randomToken(),
      browser = randomToken()
    await this.store.put<Transaction>(
      `transaction:${hash(id)}`,
      'transaction',
      {
        clientId: client.client_id,
        redirectUri: params.redirectUri,
        resource: this.config.resource,
        scopes,
        codeChallenge: params.codeChallenge,
        state: params.state,
        browserHash: hash(browser),
      },
      new Date(Date.now() + 600000)
    )
    res.cookie('__Host-eic-mcp-flow', browser, {
      secure: true,
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 600000,
    })
    res.redirect(`/mcp-auth/continue?transaction=${encodeURIComponent(id)}`)
  }
  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string
  ) {
    const row = await this.store.get<Code>(`code:${hash(code)}`)
    if (!active(row) || row.payload.clientId !== client.client_id)
      throw new InvalidGrantError('Invalid code')
    return row.payload.codeChallenge
  }
  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    verifier?: string,
    redirectUri?: string,
    resource?: URL
  ): Promise<OAuthTokens> {
    this.resource(resource)
    return this.store.transaction(async (tx) => {
      const key = `code:${hash(code)}`,
        row = await tx.get<Code>(key, true)
      if (
        !active(row) ||
        row.payload.clientId !== client.client_id ||
        row.payload.redirectUri !== redirectUri ||
        row.payload.resource !== this.config.resource ||
        (verifier !== undefined &&
          !equal(challenge(verifier), row.payload.codeChallenge))
      ) {
        throw new InvalidGrantError('Invalid code')
      }
      const user = await this.loadUser(row.payload.userId)
      if (!validUser(user) || user.email !== row.payload.email)
        throw new InvalidGrantError('Account is no longer available')
      if (!(await tx.consume(key)))
        throw new InvalidGrantError('Code already used')
      const grantKey = `grant:${randomToken()}`,
        expiry = new Date(Date.now() + this.config.refreshTtl * 1000)
      const grant: Grant = {
        userId: user.id,
        email: user.email,
        clientId: client.client_id,
        clientName: client.client_name || client.client_id,
        resource: this.config.resource,
        scopes: row.payload.scopes,
        revoked: false,
        createdAt: new Date().toISOString(),
      }
      await tx.put(grantKey, 'grant', grant, expiry)
      return this.issue(tx, grantKey, grant, expiry)
    })
  }
  private async issue(
    store: Store,
    grantKey: string,
    grant: Grant,
    expiry: Date
  ): Promise<OAuthTokens> {
    const access = randomToken(),
      expires = Math.min(
        this.config.accessTtl,
        Math.floor((expiry.getTime() - Date.now()) / 1000)
      )
    if (expires <= 0) throw new InvalidGrantError('Grant expired')
    const payload: Token = {
      grantKey,
      clientId: grant.clientId,
      resource: grant.resource,
      scopes: grant.scopes,
    }
    await store.put(
      `access:${hash(access)}`,
      'access',
      payload,
      new Date(Date.now() + expires * 1000)
    )
    let refresh: string | undefined
    if (grant.scopes.includes('offline_access')) {
      refresh = randomToken()
      await store.put(`refresh:${hash(refresh)}`, 'refresh', payload, expiry)
    }
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: expires,
      scope: grant.scopes.join(' '),
      ...(refresh ? { refresh_token: refresh } : {}),
    }
  }
  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    token: string,
    scopes?: string[],
    resource?: URL
  ): Promise<OAuthTokens> {
    // Refresh may omit resource: it is already bound to the stored grant. A supplied value must match.
    if (resource) this.resource(resource)
    const outcome = await this.store.transaction(async (tx) => {
      const key = `refresh:${hash(token)}`,
        row = await tx.get<Token>(key)
      if (
        !row ||
        row.payload.clientId !== client.client_id ||
        row.payload.resource !== this.config.resource
      )
        return null
      // Lock the family/grant first, consistently with revoke and consent management.
      const grant = await tx.get<Grant>(row.payload.grantKey, true)
      if (!active(grant) || grant.payload.revoked) return null
      const current = await tx.get<Token>(key, true)
      if (current?.consumedAt) {
        await tx.update(grant.key, { ...grant.payload, revoked: true })
        return null // Commit revocation before returning invalid_grant.
      }
      if (!active(current)) return null
      if (
        scopes &&
        (scopes.length !== grant.payload.scopes.length ||
          scopes.some((s) => !grant.payload.scopes.includes(s)))
      ) {
        throw new InvalidScopeError('Refresh cannot change the granted scopes')
      }
      const user = await this.loadUser(grant.payload.userId)
      if (!validUser(user) || user.email !== grant.payload.email) return null
      if (!(await tx.consume(key))) return null
      return this.issue(tx, grant.key, grant.payload, grant.expiresAt)
    })
    if (!outcome)
      throw new InvalidGrantError('Refresh token is invalid or has been used')
    return outcome
  }
  async identity(token: string): Promise<Identity> {
    const row = await this.store.get<Token>(`access:${hash(token)}`)
    if (!active(row) || row.payload.resource !== this.config.resource)
      throw new InvalidTokenError('Invalid access token')
    const grant = await this.store.get<Grant>(row.payload.grantKey)
    if (
      !active(grant) ||
      grant.payload.revoked ||
      grant.payload.resource !== this.config.resource ||
      grant.payload.clientId !== row.payload.clientId ||
      !(await this.clientsStore.getClient(grant.payload.clientId))
    ) {
      throw new InvalidTokenError('Grant is no longer available')
    }
    const user = await this.loadUser(grant.payload.userId)
    if (!validUser(user) || user.email !== grant.payload.email)
      throw new InvalidTokenError('Account is no longer available')
    return {
      user,
      scopes: row.payload.scopes.filter((s) =>
        grant.payload.scopes.includes(s)
      ),
      grantKey: grant.key,
      clientId: grant.payload.clientId,
    }
  }
  async verifyAccessToken(token: string) {
    const identity = await this.identity(token)
    return {
      token,
      clientId: identity.clientId,
      scopes: identity.scopes,
      resource: new URL(this.config.resource),
      extra: { userId: identity.user.id },
    }
  }
  async revokeToken(
    client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest
  ) {
    for (const kind of ['access', 'refresh']) {
      const row = await this.store.get<Token>(`${kind}:${hash(request.token)}`)
      if (!row || row.payload.clientId !== client.client_id) continue
      await this.store.transaction(async (tx) => {
        const grant = await tx.get<Grant>(row.payload.grantKey, true)
        if (grant)
          await tx.update(grant.key, { ...grant.payload, revoked: true })
      })
    }
  }
}
