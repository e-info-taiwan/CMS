/* eslint-env node */
// Only used in tests. Production always uses PostgreSQL.
const clone = (value) => structuredClone(value)
class MemoryStore {
  async reserve(key, owner, seconds) {
    const row = this.rows.get(key)
    if (row && row.expiresAt > new Date()) return false
    this.rows.set(key, {
      key,
      kind: 'lease',
      payload: { owner },
      expiresAt: new Date(Date.now() + seconds * 1000),
      consumedAt: null,
    })
    return true
  }
  async release(key, owner) {
    if (this.rows.get(key)?.payload.owner === owner) this.rows.delete(key)
  }
  constructor() {
    this.rows = new Map()
    this.tail = Promise.resolve()
  }
  async get(key) {
    return clone(this.rows.get(key) || null)
  }
  async put(key, kind, payload, expiresAt) {
    if (this.rows.has(key)) throw Error('duplicate key')
    this.rows.set(
      key,
      clone({ key, kind, payload, expiresAt, consumedAt: null })
    )
  }
  async update(key, payload) {
    this.rows.get(key).payload = clone(payload)
  }
  async consume(key) {
    const row = this.rows.get(key)
    if (!row || row.consumedAt || row.expiresAt <= new Date()) return false
    row.consumedAt = new Date()
    return true
  }
  async transaction(fn) {
    const previous = this.tail
    let release
    this.tail = new Promise((resolve) => {
      release = resolve
    })
    await previous
    const before = clone(this.rows)
    try {
      return await fn(this)
    } catch (error) {
      this.rows = before
      throw error
    } finally {
      release()
    }
  }
  async hasGrantHistory(userId) {
    return [...this.rows.values()].some(
      (row) => row.kind === 'grant' && row.payload.userId === userId
    )
  }
  async grants(userId) {
    return [...this.rows.values()]
      .filter(
        (r) =>
          r.kind === 'grant' &&
          r.payload.userId === userId &&
          !r.payload.revoked &&
          r.expiresAt > new Date()
      )
      .map(clone)
      .slice(0, 100)
  }
  async revokeAll(userId) {
    for (const row of this.rows.values())
      if (row.kind === 'grant' && row.payload.userId === userId)
        row.payload.revoked = true
  }
  async rate() {
    return true
  }
}
const config = {
  enabled: true,
  issuer: 'https://cms.example.org',
  resource: 'https://cms.example.org/mcp',
  secret: 'mcp-test-secret-different-from-cms-session-secret',
  accessTtl: 900,
  refreshTtl: 2592000,
  dcr: true,
  redirects: [
    'https://chatgpt.com/connector_platform_oauth_redirect',
    'https://claude.ai/api/mcp/auth_callback',
  ],
  cimd: ['https://chatgpt.com/oauth/client.json'],
  origins: [],
  clients: [
    {
      client_id: 'test-client',
      client_name: 'Test client',
      redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      token_endpoint_auth_method: 'none',
    },
  ],
}
module.exports = { MemoryStore, config }
