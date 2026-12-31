export type Stored<T> = {
  key: string
  kind: string
  payload: T
  expiresAt: Date
  consumedAt: Date | null
}
export type Store = {
  get<T>(key: string, lock?: boolean): Promise<Stored<T> | null>
  put<T>(key: string, kind: string, payload: T, expiresAt: Date): Promise<void>
  consume(key: string): Promise<boolean>
  update<T>(key: string, payload: T): Promise<void>
  transaction<T>(fn: (store: Store) => Promise<T>): Promise<T>
  hasGrantHistory(userId: string): Promise<boolean>
  grants<T>(userId: string): Promise<Array<Stored<T>>>
  rate(key: string, limit: number, seconds: number): Promise<boolean>
  revokeAll(userId: string): Promise<void>
  reserve(key: string, owner: string, seconds: number): Promise<boolean>
  release(key: string, owner: string): Promise<void>
}
type Sql = {
  $queryRawUnsafe<T>(sql: string, ...values: unknown[]): Promise<T>
  $executeRawUnsafe(sql: string, ...values: unknown[]): Promise<number>
  $transaction?<T>(
    fn: (tx: Sql) => Promise<T>,
    options?: { timeout: number }
  ): Promise<T>
}

export class PostgresStore implements Store {
  constructor(private sql: Sql) {}
  async reserve(key: string, owner: string, seconds: number) {
    const rows = await this.sql.$queryRawUnsafe<Array<{ key: string }>>(
      `INSERT INTO "McpRecord" (key,kind,payload,"expiresAt") VALUES ($1,'lease',jsonb_build_object('owner',$2::text),NOW()+$3*INTERVAL '1 second') ON CONFLICT (key) DO UPDATE SET payload=EXCLUDED.payload,"expiresAt"=EXCLUDED."expiresAt" WHERE "McpRecord"."expiresAt"<=NOW() RETURNING key`,
      key,
      owner,
      seconds
    )
    return rows.length === 1
  }
  async release(key: string, owner: string) {
    await this.sql.$executeRawUnsafe(
      `DELETE FROM "McpRecord" WHERE key=$1 AND kind='lease' AND payload->>'owner'=$2`,
      key,
      owner
    )
  }
  async get<T>(key: string, lock = false): Promise<Stored<T> | null> {
    const rows = await this.sql.$queryRawUnsafe<Array<Stored<T>>>(
      `SELECT key, kind, payload, "expiresAt", "consumedAt" FROM "McpRecord" WHERE key = $1${
        lock ? ' FOR UPDATE' : ''
      }`,
      key
    )
    return rows[0] || null
  }
  async put<T>(key: string, kind: string, payload: T, expiresAt: Date) {
    await this.sql.$executeRawUnsafe(
      'INSERT INTO "McpRecord" (key,kind,payload,"expiresAt") VALUES ($1,$2,$3::jsonb,$4)',
      key,
      kind,
      JSON.stringify(payload),
      expiresAt
    )
  }
  async consume(key: string) {
    return (
      (await this.sql.$executeRawUnsafe(
        'UPDATE "McpRecord" SET "consumedAt" = NOW() WHERE key=$1 AND "consumedAt" IS NULL AND "expiresAt" > NOW()',
        key
      )) === 1
    )
  }
  async update<T>(key: string, payload: T) {
    await this.sql.$executeRawUnsafe(
      'UPDATE "McpRecord" SET payload=$2::jsonb WHERE key=$1',
      key,
      JSON.stringify(payload)
    )
  }
  async transaction<T>(fn: (store: Store) => Promise<T>): Promise<T> {
    if (!this.sql.$transaction)
      throw new Error('Nested MCP transaction is not supported')
    return this.sql.$transaction((tx) => fn(new PostgresStore(tx)), {
      timeout: 5000,
    })
  }
  async hasGrantHistory(userId: string) {
    const rows = await this.sql.$queryRawUnsafe<Array<{ found: boolean }>>(
      `SELECT EXISTS (SELECT 1 FROM "McpRecord" WHERE kind='grant' AND payload->>'userId'=$1) AS found`,
      userId
    )
    return rows[0].found
  }
  async grants<T>(userId: string) {
    return this.sql.$queryRawUnsafe<Array<Stored<T>>>(
      `SELECT key,kind,payload,"expiresAt","consumedAt" FROM "McpRecord" WHERE kind='grant' AND payload->>'userId'=$1 AND payload->>'revoked'='false' AND "expiresAt">NOW() ORDER BY id DESC LIMIT 100`,
      userId
    )
  }
  async revokeAll(userId: string) {
    await this.sql.$executeRawUnsafe(
      `UPDATE "McpRecord" SET payload=jsonb_set(payload,'{revoked}','true'::jsonb) WHERE kind='grant' AND payload->>'userId'=$1 AND payload->>'revoked'='false'`,
      userId
    )
  }
  async rate(key: string, limit: number, seconds: number) {
    const rows = await this.sql.$queryRawUnsafe<Array<{ count: number }>>(
      `INSERT INTO "McpRecord" (key,kind,payload,"expiresAt") VALUES ($1,'rate','{"count":1}'::jsonb,NOW()+$2*INTERVAL '1 second')
       ON CONFLICT (key) DO UPDATE SET
       payload=jsonb_build_object('count',CASE WHEN "McpRecord"."expiresAt"<=NOW() THEN 1 ELSE ("McpRecord".payload->>'count')::int+1 END),
       "expiresAt"=CASE WHEN "McpRecord"."expiresAt"<=NOW() THEN NOW()+$2*INTERVAL '1 second' ELSE "McpRecord"."expiresAt" END
       RETURNING (payload->>'count')::int AS count`,
      key,
      seconds
    )
    return rows[0].count <= limit
  }
}
