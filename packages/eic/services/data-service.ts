import type { KeystoneContext } from '@keystone-6/core/types'
import type { RequestHandler } from 'express'
import { OAuth2Client } from 'google-auth-library'
import { getOperationAST, parse, print } from 'graphql'

// data-services PR #12. Match the entire document, including selected fields,
// then execute only our own copy. An operation name alone grants no access.
export const documents = [
  `query CountUnpublishedPosts { postsCount(where: { state: { notIn: ["published", "invisible"] } }) }`,
  `query FindDueScheduledPosts($now: DateTime!, $take: Int!, $skip: Int!) { posts( where: { state: { equals: "scheduled" } publishTime: { lt: $now } } orderBy: [{ publishTime: asc }, { id: asc }] take: $take skip: $skip ) { id title publishTime state } }`,
  `mutation PublishScheduledPosts($data: [PostUpdateArgs!]!) { updatePosts(data: $data) { id state } }`,
  `query ExistingRss($links: [String!]!) { rssArticles(where: {link: {in: $links}}, take: 200) { id source title link guid publishedAt fetchedAt summary } }`,
  `mutation CollectRss($data: RssArticleCreateInput!) { createRssArticle(data: $data) { id } }`,
  `mutation RefreshRss($where: RssArticleWhereUniqueInput!, $data: RssArticleUpdateInput!) { updateRssArticle(where: $where, data: $data) { id } }`,
  `query ExpiredRss($where: RssArticleWhereInput!) { rssArticles(where: $where, take: 100, orderBy: [{id: asc}]) { id } }`,
  `mutation DeleteExpiredRss($where: [RssArticleWhereUniqueInput!]!) { deleteRssArticles(where: $where) { id } }`,
]
const operations = new Map(
  documents.map((query) => {
    const document = parse(query)
    const name = getOperationAST(document)?.name?.value
    if (!name) throw Error('Expected one named data-service operation')
    return [print(document), { query, name }] as const
  })
)
const google = new OAuth2Client()

// Object identity is local to this process. No cookie, User role or sudo access.
const publisher = Object.freeze({ task: 'publish' })
const counter = Object.freeze({ task: 'count' })
const collector = Object.freeze({ task: 'rss' })
export const isPublisher = (session: unknown) => session === publisher
export const isCounter = (session: unknown) => session === counter
export const isCollector = (session: unknown) => session === collector

// Mirror collector.py's three calendar months in Taipei, clamping month end.
export function expiredRssFilter(now = Date.now()) {
  const offset = 8 * 3600000
  const local = new Date(now + offset)
  const day = local.getUTCDate()
  local.setUTCMonth(local.getUTCMonth() - 2, 0)
  local.setUTCDate(Math.min(day, local.getUTCDate()))
  const lt = new Date(local.getTime() - offset).toISOString()
  return {
    OR: [
      { publishedAt: { lt } },
      { publishedAt: { equals: null }, fetchedAt: { lt } },
    ],
  }
}

const rssFields = new Set([
  'source',
  'title',
  'link',
  'guid',
  'publishedAt',
  'fetchedAt',
  'summary',
])
const idOnly = (where: any) =>
  typeof where?.id === 'string' &&
  /^[1-9]\d*$/.test(where.id) &&
  Object.keys(where).length === 1

function scopeFor(name: string, variables: Record<string, any>) {
  const { data, where } = variables
  switch (name) {
    case 'CountUnpublishedPosts':
      return counter
    case 'FindDueScheduledPosts':
      return publisher
    case 'PublishScheduledPosts':
      if (
        !Array.isArray(data) ||
        !data.length ||
        !data.every(
          (entry) =>
            idOnly(entry?.where) &&
            entry.data?.state === 'published' &&
            Object.keys(entry.data).length === 1
        )
      )
        return
      return publisher
    case 'CollectRss':
    case 'RefreshRss':
      if (name === 'RefreshRss' && !idOnly(where)) return
      if (
        !data ||
        typeof data !== 'object' ||
        Array.isArray(data) ||
        !Object.keys(data).every((key) => rssFields.has(key))
      )
        return
      return collector
    case 'DeleteExpiredRss':
      if (!Array.isArray(where) || !where.every(idOnly)) return
      return collector
    case 'ExpiredRss': {
      // Do not expose arbitrary relationship predicates through RssArticleWhereInput.
      if (
        !Array.isArray(where?.source?.in) ||
        !Array.isArray(where.OR) ||
        where.OR.length !== 2 ||
        typeof where.OR[0]?.publishedAt?.lt !== 'string' ||
        where.OR[1]?.publishedAt?.equals !== null ||
        where.OR[1]?.fetchedAt?.lt !== where.OR[0].publishedAt.lt
      )
        return
      const lt = where.OR[0].publishedAt.lt
      variables.where = {
        source: { in: where.source.in },
        OR: [
          { publishedAt: { lt } },
          { publishedAt: { equals: null }, fetchedAt: { lt } },
        ],
      }
      return collector
    }
    case 'ExistingRss':
      return collector
  }
}

export function dataServiceHandler(
  context: KeystoneContext,
  env = process.env
): RequestHandler {
  const audience = env.DATA_SERVICE_AUDIENCE
  const subject = env.DATA_SERVICE_SUBJECT
  return async (req, res, next) => {
    if (
      !subject ||
      !audience ||
      !req.headers.authorization ||
      req.headers.cookie
    )
      return next()
    const fail = (status: number, message: string) => {
      res.status(status).json({ errors: [{ message }] })
    }
    res.set('Cache-Control', 'private, no-store')
    const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization)?.[1]
    if (!token) return fail(401, 'Invalid service identity')
    try {
      const ticket = await google.verifyIdToken({ idToken: token, audience })
      const claims = ticket.getPayload()
      if (
        !claims ||
        claims.sub !== subject ||
        claims.aud !== audience ||
        !Number.isFinite(claims.exp) ||
        claims.exp <= Date.now() / 1000
      ) {
        return fail(403, 'Service identity denied')
      }
    } catch {
      return fail(401, 'Invalid service identity')
    }

    const { query, variables = {}, operationName } = req.body || {}
    if (
      typeof query !== 'string' ||
      query.length > 4096 ||
      !variables ||
      typeof variables !== 'object' ||
      Array.isArray(variables)
    )
      return fail(400, 'Invalid request')
    let document
    try {
      document = operations.get(print(parse(query, { maxTokens: 256 })))
    } catch {
      return fail(400, 'Invalid query')
    }
    if (!document || (operationName != null && operationName !== document.name))
      return fail(403, 'Operation denied')
    const session = scopeFor(document.name, variables)
    if (!session) return fail(403, 'Operation denied')
    try {
      const result = await context
        .exitSudo()
        .withSession(session)
        .graphql.raw({ query: document.query, variables })
      if (result.errors?.length) {
        console.error(
          '[data-service]',
          document.name,
          result.errors.map((e) => e.extensions?.code)
        )
        return fail(400, 'Service operation failed')
      }
      res.json({ data: result.data })
    } catch {
      fail(500, 'Service operation failed')
    }
  }
}
