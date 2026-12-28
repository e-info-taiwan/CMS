import type { DocsTab, Structural } from './docs-import'
import { z } from 'zod'
import { ToolError } from '../mcp/errors'

const id = z.string().regex(/^[\w-]{1,200}$/)
export const driveQuery = z.discriminatedUnion('op', [
  z.object({ op: z.literal('connect') }).strict(),
  z.object({ op: z.literal('disconnect') }).strict(),
  z
    .object({
      op: z.literal('list'),
      q: z.string().trim().max(200).default(''),
      parent: id.optional(),
      pageToken: z.string().max(4096).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('read'),
      id,
      resourceKey: id.optional(),
      sheetId: z.number().int().nonnegative().optional(),
      range: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z]{1,3}[1-9]\d{0,6}:[A-Z]{1,3}[1-9]\d{0,6}$/)
        .optional(),
    })
    .strict(),
])
const drive = 'https://www.googleapis.com/drive/v3/files'
const google = 'application/vnd.google-apps.'
const fields =
  'id,name,mimeType,modifiedTime,resourceKey,capabilities(canDownload)'
type FileInfo = {
  id: string
  name: string
  mimeType: string
  resourceKey?: string
  modifiedTime?: string
  capabilities?: { canDownload?: boolean }
}
function info(file: FileInfo) {
  const kind =
    file.mimeType === google + 'document'
      ? 'doc'
      : file.mimeType === google + 'spreadsheet'
      ? 'sheet'
      : file.mimeType === google + 'folder'
      ? 'folder'
      : file.mimeType.startsWith('text/') ||
        file.mimeType === 'application/json'
      ? 'text'
      : ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(
          file.mimeType
        )
      ? 'image'
      : 'file'
  return {
    id: file.id,
    name: file.name,
    kind,
    modifiedTime: file.modifiedTime,
    resourceKey: file.resourceKey,
  }
}
function blocks(items: Structural[] = []): string {
  return items
    .map(
      (b) =>
        b.paragraph?.elements
          ?.map(
            (e) =>
              e.textRun?.content ||
              e.richLink?.richLinkProperties?.title ||
              e.richLink?.richLinkProperties?.uri ||
              ''
          )
          .join('') ??
        (b.table
          ? (b.table.tableRows || [])
              .map((row) =>
                row.tableCells
                  ?.map((cell) => blocks(cell.content).trim())
                  .join('\t')
              )
              .join('\n') + '\n'
          : b.tableOfContents
          ? blocks(b.tableOfContents.content)
          : '')
    )
    .join('')
}
function docs(tabs: DocsTab[], root = true): string {
  if (root && tabs.length === 1 && !tabs[0].childTabs?.length)
    return blocks(tabs[0].documentTab?.body?.content)
  return tabs
    .map((t) =>
      [
        t.title,
        blocks(t.documentTab?.body?.content),
        docs(t.childTabs || [], false),
      ].join('\n')
    )
    .join('\n')
}
function column(value: string) {
  return [...value].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0)
}
export async function readDrive(
  token: string,
  input: z.infer<typeof driveQuery>,
  richDocument = false
) {
  const get = async (
    url: string,
    params: Record<string, string>,
    format: 'json' | 'text' | 'image' = 'json'
  ) => {
    const headers: Record<string, string> = { Authorization: 'Bearer ' + token }
    if (input.op === 'read' && input.resourceKey)
      headers['X-Goog-Drive-Resource-Keys'] = input.id + '/' + input.resourceKey
    const response = await fetch(url + '?' + new URLSearchParams(params), {
      headers,
      signal: AbortSignal.timeout(20000),
      redirect: 'error',
      cache: 'no-store',
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw new ToolError(
        response.status === 401
          ? 'DRIVE_CONNECT'
          : response.status === 403 || response.status === 404
          ? 'DRIVE_DENIED'
          : response.status === 400
          ? 'DRIVE_RANGE'
          : 'DRIVE_ERROR'
      )
    }
    const reader = response.body.getReader()
    let size = 0
    const chunks: Uint8Array[] = []
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 8 * 1024 * 1024) {
        await reader.cancel()
        throw new ToolError('DRIVE_LARGE')
      }
      chunks.push(value)
    }
    if (format === 'image') return Buffer.concat(chunks).toString('base64')
    const raw = Buffer.concat(chunks).toString('utf8')
    return format === 'text' ? raw : JSON.parse(raw)
  }
  if (input.op === 'list') {
    const query = ['trashed = false']
    if (input.q)
      query.push("name contains '" + input.q.replace(/['\\]/g, '\\$&') + "'")
    if (input.parent) query.push("'" + input.parent + "' in parents")
    const result = await get(drive, {
      q: query.join(' and '),
      fields: 'nextPageToken,incompleteSearch,files(' + fields + ')',
      pageSize: '20',
      orderBy: 'modifiedTime desc',
      includeItemsFromAllDrives: 'true',
      supportsAllDrives: 'true',
      ...(input.pageToken ? { pageToken: input.pageToken } : {}),
    })
    return {
      items: (result.files || []).map(info),
      next: result.nextPageToken,
      incomplete: result.incompleteSearch,
    }
  }
  if (input.op !== 'read') throw new ToolError('INVALID_ARGUMENTS')
  const url = drive + '/' + input.id
  const file: FileInfo = await get(url, { fields, supportsAllDrives: 'true' })
  const item = info(file)
  if (
    item.kind === 'folder' ||
    item.kind === 'file' ||
    file.capabilities?.canDownload === false
  )
    return { item, external: true }
  if (item.kind === 'image') {
    const data = await get(
      url,
      { alt: 'media', supportsAllDrives: 'true' },
      'image'
    )
    return { item, image: 'data:' + file.mimeType + ';base64,' + data }
  }
  if (item.kind === 'sheet') {
    const base = 'https://sheets.googleapis.com/v4/spreadsheets/' + input.id
    const meta = await get(base, {
      fields:
        'sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))',
    })
    const sheets = meta.sheets.map(
      (s: {
        properties: {
          sheetId: number
          title: string
          gridProperties?: { rowCount: number; columnCount: number }
        }
      }) => s.properties
    ) as {
      sheetId: number
      title: string
      gridProperties?: { rowCount: number; columnCount: number }
    }[]
    const sheet =
      input.sheetId === undefined
        ? sheets[0]
        : sheets.find((s) => s.sheetId === input.sheetId)
    if (!sheet?.gridProperties) throw new ToolError('DRIVE_RANGE')
    const grid = sheet.gridProperties
    const range =
      input.range ||
      'A1:' +
        String.fromCharCode(64 + Math.min(10, grid.columnCount)) +
        Math.min(50, grid.rowCount)
    const parts = range.match(/[A-Z]+|\d+/g)
    if (!parts || parts.length !== 4) throw new ToolError('DRIVE_RANGE')
    const [left, top, right, bottom] = parts
    if (
      +bottom < +top ||
      +bottom - +top >= 100 ||
      column(right) < column(left) ||
      column(right) - column(left) >= 26 ||
      +bottom > grid.rowCount ||
      column(right) > grid.columnCount
    )
      throw new ToolError('DRIVE_RANGE')
    const address = "'" + sheet.title.replace(/'/g, "''") + "'!" + range
    const data = await get(base + '/values/' + encodeURIComponent(address), {
      valueRenderOption: 'FORMATTED_VALUE',
    })
    const rows: string[][] = data.values || []
    if (JSON.stringify(rows).length > 150000) throw new ToolError('DRIVE_RANGE')
    return { item, sheets, sheetId: sheet.sheetId, range, rows }
  }
  if (item.kind === 'doc') {
    const tabs: DocsTab[] =
      (
        await get('https://docs.googleapis.com/v1/documents/' + input.id, {
          includeTabsContent: 'true',
          suggestionsViewMode: 'PREVIEW_WITHOUT_SUGGESTIONS',
        })
      ).tabs || []
    const text = docs(tabs)
    if (richDocument) {
      if (text.length > 50000) throw new ToolError('DOC_LONG')
      const { importDocs } = await import('./docs-import')
      const imported = await importDocs(tabs, item.name)
      return { item, text, truncated: false, imported }
    }
    return {
      item,
      text: text.slice(0, 100000),
      truncated: text.length > 100000,
    }
  }
  const text: string = await get(
    url,
    { alt: 'media', supportsAllDrives: 'true' },
    'text'
  )
  return { item, text: text.slice(0, 100000), truncated: text.length > 100000 }
}
