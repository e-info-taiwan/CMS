/* eslint-env node */
/* eslint-disable @typescript-eslint/no-var-requires */
const { PrismaClient } = require('@prisma/client')

// Default is a count-only dry run. Expiry (not consumedAt) is the boundary:
// consumed refresh hashes must survive until their whole grant expires.
async function main() {
  const args = process.argv.slice(2)
  if (
    args.some((arg) => !['--apply', '--dry-run'].includes(arg)) ||
    args.length > 1
  ) {
    throw new Error('Usage: yarn mcp:cleanup [--dry-run|--apply]')
  }
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
  const prisma = new PrismaClient()
  try {
    const counts = await prisma.$queryRawUnsafe(
      `SELECT kind, COUNT(*)::int AS count FROM "McpRecord" WHERE "expiresAt" < NOW() AND kind IN ('transaction','code','access','refresh','grant','rate','lease','write_result','assistant-confirm','drive-grant') GROUP BY kind`
    )
    console.info('Expired MCP records', counts)
    if (!args.includes('--apply')) return
    let total = 0,
      deleted
    do {
      deleted = await prisma.$executeRawUnsafe(
        `DELETE FROM "McpRecord" WHERE id IN (SELECT id FROM "McpRecord" WHERE "expiresAt" < NOW() AND kind IN ('transaction','code','access','refresh','grant','rate','lease','write_result','assistant-confirm','drive-grant') ORDER BY "expiresAt" LIMIT 1000 FOR UPDATE SKIP LOCKED)`
      )
      total += deleted
    } while (deleted === 1000)
    console.info('Deleted expired MCP records', { total })
  } finally {
    await prisma.$disconnect()
  }
}

main().catch(() => {
  console.error(
    'MCP cleanup failed; verify arguments, database access and migration status'
  )
  process.exitCode = 1
})
