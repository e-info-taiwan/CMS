import { list } from '@keystone-6/core'
import { text, json, timestamp } from '@keystone-6/core/fields'

// Server-only OAuth storage. Never exposed through GraphQL, including gql/preview deployments.
export default list({
  fields: {
    key: text({ isIndexed: 'unique', validation: { isRequired: true } }),
    kind: text({ isIndexed: true, validation: { isRequired: true } }),
    payload: json(),
    expiresAt: timestamp({ isIndexed: true, validation: { isRequired: true } }),
    consumedAt: timestamp(),
  },
  graphql: { omit: true },
  ui: { isHidden: true },
  access: {
    operation: {
      query: () => false,
      create: () => false,
      update: () => false,
      delete: () => false,
    },
  },
})
