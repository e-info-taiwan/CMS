/* eslint-env node */
/* eslint-disable @typescript-eslint/no-var-requires */
const path = require('path')

async function main() {
  const args = process.argv.slice(2)
  if (
    args.length > 1 ||
    args.some((arg) => !['--apply', '--dry-run'].includes(arg))
  )
    throw Error('Use --apply or --dry-run')
  const built = require(path.resolve(__dirname, '../.keystone/config.js'))
  const { getContext } = require('@keystone-6/core/context')
  const prismaModule = require('@prisma/client')
  if (!built.mcpScheduleWorker)
    throw Error('Rebuild CMS before running the MCP scheduler')
  const context = getContext(built.default, prismaModule)
  try {
    const result = await built.mcpScheduleWorker(
      context,
      args.includes('--apply')
    )
    console.info('MCP scheduled posts', result)
    if (result.failed || result.blocked) process.exitCode = 1
  } finally {
    await context.prisma.$disconnect()
  }
}
main().catch(() => {
  console.error(
    'MCP scheduler failed; check configuration, build, database access and migrations'
  )
  process.exitCode = 1
})
