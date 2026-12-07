import crypto from 'crypto'

export const randomToken = () => crypto.randomBytes(32).toString('base64url')
export const hash = (value: string) =>
  crypto.createHash('sha256').update(value).digest('hex')
export const challenge = (value: string) =>
  crypto.createHash('sha256').update(value).digest('base64url')
export function equal(a: string, b: string): boolean {
  return Boolean(
    a &&
      b &&
      Buffer.byteLength(a) === Buffer.byteLength(b) &&
      crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b))
  )
}
export function sign(secret: string, value: string): string {
  return crypto.createHmac('sha256', secret).update(value).digest('base64url')
}
export const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      }[c] as string)
  )
