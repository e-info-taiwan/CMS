/* eslint-env node */
// Preserve the incoming authority for MCP's canonical-host validation. Do not
// use X-Forwarded-Host, which may have been supplied by the caller.
module.exports = function mcpProxyHeaders(req, options) {
  if (process.env.MCP_ENABLED !== 'true') return
  const path = (req.url || '').split('?')[0]
  const prefixes = [
    '/api/editor-assistant',
    '/mcp',
    '/mcp-auth',
    '/mcp-connections',
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-authorization-server',
  ]
  if (
    !prefixes.some((prefix) => path === prefix || path.startsWith(prefix + '/'))
  )
    return
  options.headers.host = req.headers[':authority'] || req.headers.host || ''
}
