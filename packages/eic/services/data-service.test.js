/* eslint-env jest, node */
const { generateKeyPairSync, sign } = require('crypto')
const { OAuth2Client } = require('google-auth-library')
const { parse, print, buildSchema, validate } = require('graphql')
const { readFileSync } = require('fs')
const {
  dataServiceHandler,
  documents,
  expiredRssFilter,
  isPublisher,
  isCounter,
  isCollector,
} = require('./data-service')

const env = {
  DATA_SERVICE_SUBJECT: '123',
  DATA_SERVICE_AUDIENCE: 'https://cms.test',
}
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
})
// Stub only the certificate download. Run Google's signature and claim checks.
beforeAll(() => {
  jest
    .spyOn(OAuth2Client.prototype, 'getFederatedSignonCertsAsync')
    .mockResolvedValue({
      certs: { test: publicKey.export({ type: 'spki', format: 'pem' }) },
    })
})
afterAll(() => jest.restoreAllMocks())

function token(overrides = {}) {
  const now = Math.floor(Date.now() / 1000)
  const encode = (value) =>
    Buffer.from(JSON.stringify(value)).toString('base64url')
  const message =
    encode({ alg: 'RS256', kid: 'test' }) +
    '.' +
    encode({
      iss: 'https://accounts.google.com',
      aud: env.DATA_SERVICE_AUDIENCE,
      sub: env.DATA_SERVICE_SUBJECT,
      iat: now - 100,
      exp: now + 3600,
      ...overrides,
    })
  return (
    'Bearer ' +
    message +
    '.' +
    sign('RSA-SHA256', Buffer.from(message), privateKey).toString('base64url')
  )
}

async function invoke({
  query = documents[0],
  variables = {},
  authorization = token(),
  cookie,
  config = env,
  operationName,
} = {}) {
  const raw = jest.fn().mockResolvedValue({ data: { ok: true } })
  const withSession = jest.fn(() => ({ graphql: { raw } }))
  const handler = dataServiceHandler(
    { exitSudo: () => ({ withSession }) },
    config
  )
  const res = {
    set: jest.fn(),
    status: jest.fn().mockReturnThis(),
    json: jest.fn(),
  }
  const next = jest.fn()
  await handler(
    {
      headers: { authorization, cookie },
      body: { query, variables, operationName },
    },
    res,
    next
  )
  return { session: withSession.mock.calls[0]?.[0], raw, next, res }
}

test('all scheduled operations validate against the CMS schema', () => {
  const schema = buildSchema(
    readFileSync(require.resolve('../schema.graphql'), 'utf8')
  )
  expect(documents).toHaveLength(8)
  for (const query of documents)
    expect(validate(schema, parse(query))).toEqual([])
})

test('scopes only the pinned documents and grants no user role', async () => {
  const data = [{ where: { id: '5' }, data: { state: 'published' } }]
  const where = { source: { in: ['test'] }, ...expiredRssFilter() }
  const variables = [
    {},
    { now: new Date().toISOString(), skip: 0, take: 10 },
    { data },
    { links: [] },
    { data: { title: 'new' } },
    { where: { id: '3' }, data: { title: 'edit' } },
    { where },
    { where: [{ id: '1' }] },
  ]
  for (const [i, doc] of documents.entries()) {
    const { session, raw } = await invoke({
      query: print(parse(doc)),
      variables: variables[i],
    })
    expect(raw).toHaveBeenCalledTimes(1)
    expect(session.data).toBeUndefined()
    expect(isCounter(session)).toBe(i === 0)
    expect(isPublisher(session)).toBe(i === 1 || i === 2)
    expect(isCollector(session)).toBe(i >= 3)
    expect(isCollector({ ...session })).toBe(false)
  }
})

test('rejects wrong issuer, subject, audience, expired or tampered ID tokens', async () => {
  for (const authorization of [
    token({ iss: 'other' }),
    token({ sub: '999' }),
    token({ aud: 'https://other.test' }),
    token({ exp: Math.floor(Date.now() / 1000) - 1 }),
    token() + 'BAD',
    'Bearer invalid',
  ]) {
    const { raw, res, next } = await invoke({ authorization })
    expect(raw).not.toHaveBeenCalled()
    expect(next).not.toHaveBeenCalled()
    expect([401, 403]).toContain(res.status.mock.calls[0][0])
  }
})

test('disabled config, cookies and requests without a token stay with Keystone', async () => {
  for (const options of [
    { config: {} },
    { cookie: 'session=abc' },
    { authorization: '' },
  ]) {
    const { raw, next } = await invoke(options)
    expect(raw).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalled()
  }
})

test('denies substituted documents, extra fields and unrelated writes', async () => {
  for (const args of [
    { query: 'query CountUnpublishedPosts { users { id } }' },
    { query: documents[0] + ' query Another { users { id } }' },
    { query: documents[1].replace('id title', 'id title createdBy { id }') },
    { operationName: 'Other' },
    {
      query: documents[2],
      variables: {
        data: [
          {
            where: { id: '5' },
            data: { state: 'published', title: 'changed' },
          },
        ],
      },
    },
    {
      query: documents[2],
      variables: { data: [{ where: { id: '5' }, data: { state: 'draft' } }] },
    },
    {
      query: documents[4],
      variables: { data: { createdBy: { connect: { id: '1' } } } },
    },
    {
      query: documents[6],
      variables: { where: { createdBy: { id: { equals: '1' } } } },
    },
    {
      query: documents[7],
      variables: { where: [{ link: 'https://example.test' }] },
    },
  ]) {
    const { raw, res } = await invoke(args)
    expect(raw).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(403)
  }
})

test('three-month retention clamps to the last day of February in Taipei', () => {
  const lt = '2024-02-28T16:30:00.000Z'
  expect(expiredRssFilter(Date.parse('2024-05-30T16:30:00Z'))).toEqual({
    OR: [
      { publishedAt: { lt } },
      { publishedAt: { equals: null }, fetchedAt: { lt } },
    ],
  })
})
