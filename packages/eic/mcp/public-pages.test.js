/* eslint-env jest, node */
/* eslint-disable @typescript-eslint/no-var-requires */
const express = require('express')
const { registerPublicPages } = require('../express-mini-apps/public-pages')

let server, base
const paths = ['/about', '/privacy', '/terms']
beforeAll(async () => {
  const app = express()
  registerPublicPages(app)
  app.use((_req, res) => res.redirect('/signin'))
  await new Promise((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', resolve).on('error', reject)
  })
  base = 'http://127.0.0.1:' + server.address().port
})
afterAll(() => new Promise((resolve) => server.close(resolve)))

test.each(paths)(
  '%s is public, static and links to all three pages',
  async (path) => {
    const res = await fetch(base + path + '?from=untrusted-value', {
      redirect: 'manual',
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(
      /text\/html; charset=utf-8/i
    )
    expect(res.headers.get('content-security-policy')).toContain(
      "default-src 'none'"
    )
    expect(res.headers.has('set-cookie')).toBe(false)
    const html = await res.text()
    expect(html).not.toMatch(/untrusted-value|<script/i)
    for (const href of [...paths, '/signin'])
      expect(html).toContain(`href="${href}"`)
    expect(html).toContain(`href="${path}" aria-current="page"`)
    if (path === '/privacy') {
      for (const term of ['drive.readonly', 'Gemini', '撤銷授權', '刪除'])
        expect(html).toContain(term)
    }
  }
)
test.each(['/', '/posts', '/privacy/private', '/api/graphql'])(
  '%s falls through to the existing access checks',
  async (path) => {
    const res = await fetch(base + path, { redirect: 'manual' })
    expect(res.headers.get('location')).toBe('/signin')
  }
)
