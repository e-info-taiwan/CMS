/* eslint-env node */
/* eslint-disable @typescript-eslint/no-var-requires */
const fs = require('fs/promises')
const path = require('path')

// One image serves environments with different GraphQL feature flags. Refresh
// only GraphQL metadata; never rewrite the reviewed database schema at startup.
async function prepareRuntimeSchema(cwd = path.resolve(__dirname, '..')) {
  const { createSystem, initConfig } = require('@keystone-6/core/system')
  const {
    getCommittedArtifacts,
  } = require('@keystone-6/core/___internal-do-not-use-will-break-in-patch/artifacts')
  const config = initConfig(
    require(path.join(cwd, '.keystone/config.js')).default
  )
  const { graphQLSchema } = createSystem(config)
  const artifacts = await getCommittedArtifacts(config, graphQLSchema)
  const prisma = await fs.readFile(path.join(cwd, 'schema.prisma'), 'utf8')
  if (prisma !== artifacts.prisma) {
    throw new Error(
      'Runtime Prisma schema differs from the image; rebuild with reviewed migrations'
    )
  }
  const graphqlPath = path.join(cwd, 'schema.graphql')
  if ((await fs.readFile(graphqlPath, 'utf8')) !== artifacts.graphql) {
    await fs.writeFile(graphqlPath, artifacts.graphql)
    console.info(
      'Updated GraphQL metadata for runtime feature flags; Prisma schema unchanged'
    )
  }
}

module.exports = { prepareRuntimeSchema }

if (require.main === module) {
  prepareRuntimeSchema().then(
    () => process.exit(0),
    (error) => {
      console.error('Runtime schema preparation failed:', error.message)
      process.exit(1)
    }
  )
}
