export type ProvidedClient = {
  client_id: string
  client_name: string
  redirect_uris: string[]
  token_endpoint_auth_method:
    | 'none'
    | 'client_secret_basic'
    | 'client_secret_post'
  client_secret_hash?: string
}

export type McpConfig = {
  enabled: boolean
  writeEnabled: boolean
  aiEnabled: boolean
  resource: string
  issuer: string
  secret: string
  accessTtl: number
  refreshTtl: number
  dcr: boolean
  redirects: string[]
  cimd: string[]
  clients: ProvidedClient[]
  origins: string[]
}

function list(raw?: string): string[] {
  return (raw || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
}

export function httpsUrl(value: string): URL {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error('MCP requires an HTTPS URL without credentials or fragment')
  }
  return url
}

export function readMcpConfig(env = process.env): McpConfig {
  const enabled = env.MCP_ENABLED === 'true'
  const config: McpConfig = {
    enabled,
    writeEnabled: env.MCP_WRITE_ENABLED === 'true',
    aiEnabled: env.MCP_AI_TOOLS_ENABLED === 'true',
    resource: env.MCP_PUBLIC_URL || '',
    issuer: env.MCP_OAUTH_ISSUER || '',
    secret: env.MCP_OAUTH_TRANSACTION_SECRET || '',
    accessTtl: 900,
    refreshTtl: 2592000,
    dcr: env.MCP_DCR_ENABLED === 'true',
    redirects: list(env.MCP_DCR_ALLOWED_REDIRECT_URIS),
    cimd: list(env.MCP_CIMD_ALLOWED_CLIENTS),
    clients: [],
    origins: list(env.MCP_ALLOWED_ORIGINS),
  }
  if (!enabled) return config
  if (
    (env.ACCESS_CONTROL_STRATEGY || 'cms') !== 'cms' ||
    env.DATABASE_PROVIDER === 'sqlite'
  ) {
    throw new Error('MCP requires cms access control and PostgreSQL')
  }
  const resource = httpsUrl(config.resource),
    issuer = httpsUrl(config.issuer)
  if (
    resource.pathname !== '/mcp' ||
    resource.search ||
    issuer.pathname !== '/' ||
    issuer.search ||
    issuer.origin !== resource.origin ||
    config.issuer !== issuer.origin
  ) {
    throw new Error(
      'MCP_PUBLIC_URL must be https://host/mcp and MCP_OAUTH_ISSUER exactly https://host'
    )
  }
  if (
    config.secret.length < 32 ||
    config.secret === env.SESSION_SECRET ||
    !env.SESSION_SECRET ||
    env.SESSION_SECRET.length < 32 ||
    env.SESSION_SECRET.startsWith('default_session_secret')
  ) {
    throw new Error(
      'MCP requires separate stable session and transaction secrets (at least 32 characters)'
    )
  }
  if (
    !(env.GOOGLE_OAUTH_CLIENT_ID || env.GOOGLE_CLIENT_ID) ||
    !(env.GOOGLE_OAUTH_CLIENT_SECRET || env.GOOGLE_CLIENT_SECRET) ||
    (env.GOOGLE_OAUTH_REDIRECT_URI || env.GOOGLE_REDIRECT_URI) !==
      `${issuer.origin}/api/auth/google/callback`
  ) {
    throw new Error(
      'MCP requires configured Google OAuth with the canonical CMS callback'
    )
  }
  for (const [field, name, fallback, max] of [
    ['accessTtl', 'MCP_ACCESS_TOKEN_TTL_SECONDS', 900, 3600],
    ['refreshTtl', 'MCP_REFRESH_TOKEN_TTL_SECONDS', 2592000, 2592000],
  ] as const) {
    const value = Number(env[name] || fallback)
    if (!Number.isInteger(value) || value < 60 || value > max)
      throw new Error(`Invalid ${name}`)
    config[field] = value
  }
  config.clients = JSON.parse(env.MCP_OAUTH_CLIENTS_JSON || '[]')
  if (!Array.isArray(config.clients))
    throw new Error('MCP_OAUTH_CLIENTS_JSON must be an array')
  const ids = new Set<string>()
  for (const client of config.clients) {
    if (
      !client.client_id ||
      client.client_id.includes(':') ||
      ids.has(client.client_id) ||
      !client.client_name ||
      !Array.isArray(client.redirect_uris) ||
      !client.redirect_uris.length ||
      !['none', 'client_secret_basic', 'client_secret_post'].includes(
        client.token_endpoint_auth_method
      ) ||
      (client.token_endpoint_auth_method !== 'none' &&
        !/^[a-f0-9]{64}$/.test(client.client_secret_hash || '')) ||
      (client.token_endpoint_auth_method === 'none' &&
        client.client_secret_hash)
    ) {
      throw new Error('Invalid or duplicate MCP provided client')
    }
    ids.add(client.client_id)
    client.redirect_uris.forEach(httpsUrl)
  }
  config.redirects.forEach(httpsUrl)
  config.cimd.forEach(httpsUrl)
  config.origins.forEach((origin) => {
    if (httpsUrl(origin).origin !== origin)
      throw new Error('Invalid MCP origin')
  })
  if (config.dcr && !config.redirects.length)
    throw new Error('DCR requires exact redirect URI allowlist')
  if (!config.dcr && !config.cimd.length && !config.clients.length)
    throw new Error(
      'MCP requires at least one allowed client registration method'
    )
  return config
}

export function supportedScopes(config: McpConfig): string[] {
  return [
    'cms:read',
    ...(config.aiEnabled ? ['cms:ai'] : []),
    ...(config.writeEnabled ? ['cms:write', 'cms:publish'] : []),
    'offline_access',
  ]
}
