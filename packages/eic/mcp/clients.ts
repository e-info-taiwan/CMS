import https from 'https'
import dns from 'dns/promises'
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js'
import {
  InvalidClientError,
  InvalidClientMetadataError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js'
import { httpsUrl, McpConfig, supportedScopes } from './config'
import { hash, randomToken } from './crypto'
import type { Store } from './store'
// Already used by Express/proxy-addr; declared directly for this security boundary.
import ipaddr from 'ipaddr.js'

type ClientData = OAuthClientInformationFull & {
  fetchedAt?: number
  source?: string
  application_type?: 'native' | 'web'
}
const clientKey = (id: string) => `client:${hash(id)}`
const forever = () => new Date('2100-01-01T00:00:00Z')

// Only literal loopback destinations are eligible for native app callbacks.
// Preserve the raw URI for matching; URL normalization must not broaden it.
const loopbackAuthority =
  /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::[0-9]+)?\//
export function isLoopbackRedirect(value: string): boolean {
  if (!loopbackAuthority.test(value)) return false
  try {
    const url = new URL(value)
    return (
      !url.username &&
      !url.password &&
      !url.hash &&
      !value.includes('#') &&
      url.port !== '0'
    )
  } catch {
    return false
  }
}

export function clientRedirectAllowed(
  client: ClientData,
  requested: string
): boolean {
  try {
    const url = new URL(requested)
    if (url.username || url.password || requested.includes('#')) return false
  } catch {
    return false
  }
  return client.redirect_uris.some((registered) => {
    if (requested === registered) return true
    // RFC 8252: only the port may vary. Host, path and query stay exact,
    // and the exception is confined to explicitly allowed native CIMD clients.
    if (
      client.source !== 'cimd' ||
      client.application_type !== 'native' ||
      !isLoopbackRedirect(requested) ||
      !isLoopbackRedirect(registered)
    )
      return false
    const withoutPort = (uri: string) =>
      uri.replace(loopbackAuthority, 'http://$1/')
    return withoutPort(requested) === withoutPort(registered)
  })
}

function validDocumentRedirect(
  uri: unknown,
  id: string,
  native: boolean
): boolean {
  if (typeof uri !== 'string') return false
  if (native && isLoopbackRedirect(uri)) return true
  try {
    return httpsUrl(uri).origin === new URL(id).origin
  } catch {
    return false
  }
}

export async function fetchClientDocument(
  value: string
): Promise<Record<string, unknown>> {
  const url = httpsUrl(value)
  let dnsTimer: ReturnType<typeof setTimeout> | undefined
  const addresses = await Promise.race([
    dns.lookup(url.hostname, { all: true }),
    new Promise<never>((_resolve, reject) => {
      dnsTimer = setTimeout(
        () => reject(new InvalidClientError('Client metadata DNS timeout')),
        2000
      )
    }),
  ]).finally(() => clearTimeout(dnsTimer))
  if (
    !addresses.length ||
    addresses.some(({ address }) => {
      let ip = ipaddr.parse(address)
      if (ip.kind() === 'ipv6' && (ip as ipaddr.IPv6).isIPv4MappedAddress())
        ip = (ip as ipaddr.IPv6).toIPv4Address()
      return ip.range() !== 'unicast'
    })
  )
    throw new InvalidClientError(
      'Client metadata must resolve to a public address'
    )
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: { Accept: 'application/json' },
        // Pin the validated DNS answer for the connection; never follow redirects.
        lookup: ((
          _host: string,
          options: { all?: boolean },
          callback: (...args: unknown[]) => void
        ) => {
          // Node's autoSelectFamily requests all addresses (Node 20+).
          // Both forms must use only the already validated DNS answers.
          if (options.all) callback(null, addresses)
          else callback(null, addresses[0].address, addresses[0].family)
        }) as never,
      },
      (res) => {
        if (
          res.statusCode !== 200 ||
          !res.headers['content-type']?.includes('application/json')
        ) {
          res.resume()
          reject(new InvalidClientError('Invalid client metadata response'))
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk) => {
          size += chunk.length
          if (size > 65536) req.destroy(new Error('Metadata too large'))
          else chunks.push(chunk)
        })
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
          } catch {
            reject(new InvalidClientError('Invalid client metadata JSON'))
          }
        })
        res.on('error', reject)
      }
    )
    const timer = setTimeout(
      () => req.destroy(new Error('Metadata timeout')),
      3000
    )
    req.on('close', () => clearTimeout(timer))
    req.on('error', reject)
  })
}

export class ClientStore {
  constructor(
    private store: Store,
    private config: McpConfig,
    private fetchDocument = fetchClientDocument
  ) {}

  async getClient(id: string): Promise<ClientData | undefined> {
    if (!id || id.length > 2048) return undefined
    const record = await this.store.get<ClientData>(clientKey(id))
    if (record?.consumedAt) return undefined
    const configured = this.config.clients.find((c) => c.client_id === id)
    if (configured)
      return {
        ...configured,
        client_secret: configured.client_secret_hash,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        scope: supportedScopes(this.config).join(' '),
      }
    if (id.startsWith('https://')) {
      if (!this.config.cimd.includes(id)) return undefined
      if (record && (record.payload.fetchedAt || 0) > Date.now() - 300000)
        return record.payload
      const doc = await this.fetchDocument(id)
      const methods = Array.isArray(doc.token_endpoint_auth_methods_supported)
        ? doc.token_endpoint_auth_methods_supported
        : [doc.token_endpoint_auth_method || 'none']
      if (
        doc.client_id !== id ||
        !methods.includes('none') ||
        !Array.isArray(doc.redirect_uris) ||
        !doc.redirect_uris.length ||
        doc.redirect_uris.length > 20 ||
        doc.redirect_uris.some(
          (uri) =>
            !validDocumentRedirect(uri, id, doc.application_type === 'native')
        )
      ) {
        throw new InvalidClientMetadataError('Invalid or unsupported CIMD')
      }
      const client: ClientData = {
        client_id: id,
        client_name: new URL(id).host,
        redirect_uris: doc.redirect_uris as string[],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        scope: supportedScopes(this.config).join(' '),
        fetchedAt: Date.now(),
        source: 'cimd',
        application_type: doc.application_type === 'native' ? 'native' : 'web',
      }
      if (record) await this.store.update(clientKey(id), client)
      else {
        try {
          await this.store.put(clientKey(id), 'client', client, forever())
        } catch (error) {
          if (!(await this.store.get(clientKey(id)))) throw error
        }
      }
      return client
    }
    return record && record.expiresAt > new Date() ? record.payload : undefined
  }

  async registerClient(
    input: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>
  ): Promise<OAuthClientInformationFull> {
    if (
      !this.config.dcr ||
      input.token_endpoint_auth_method !== 'none' ||
      !input.redirect_uris.length ||
      input.redirect_uris.length > 5 ||
      input.redirect_uris.some((uri) => !this.config.redirects.includes(uri)) ||
      input.grant_types?.some(
        (type) => !['authorization_code', 'refresh_token'].includes(type)
      ) ||
      input.response_types?.some((type) => type !== 'code') ||
      (input.scope || '')
        .split(' ')
        .filter(Boolean)
        .some((scope) => !supportedScopes(this.config).includes(scope))
    ) {
      throw new InvalidClientMetadataError(
        'Registration is not allowed by the CMS client policy'
      )
    }
    const client: ClientData = {
      client_id: `eic_${randomToken()}`,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: (input.client_name || 'MCP client').slice(0, 120),
      redirect_uris: input.redirect_uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: supportedScopes(this.config).join(' '),
      source: 'dcr',
    }
    await this.store.put(
      clientKey(client.client_id),
      'client',
      client,
      forever()
    )
    return client
  }
}
