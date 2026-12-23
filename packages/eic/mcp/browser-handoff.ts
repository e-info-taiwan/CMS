import type { Response } from 'express'
import { escapeHtml } from './crypto'

// Only call with a validated client callback or a server-built Google login URL.
// A 302/303 after a form POST remains subject to the submitting document's
// form-action CSP in Chromium/WebKit. Commit a new document before navigating,
// so the consent form can keep form-action 'self' even for native loopback
// callbacks and login providers with further redirects.
export function browserHandoff(res: Response, target: string) {
  const url = escapeHtml(target)
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'"
  )
  res
    .status(200)
    .type('html')
    .send(
      `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="0;url=${url}"><title>繼續連線</title></head><body><h1>正在繼續連線</h1><p>若未自動跳轉，請按下方連結繼續。</p><p><a href="${url}" rel="noreferrer">繼續連線</a></p></body></html>`
    )
}
