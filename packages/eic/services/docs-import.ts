import {
  contentBlocks,
  RichBlock,
  safeContentUrl,
  TextBlock,
} from '../mcp/content'
import { photoUpload } from '../mcp/editorial'
import { hash } from '../mcp/crypto'
import { ToolError } from '../mcp/errors'

type Color = {
  color?: { rgbColor?: { red?: number; green?: number; blue?: number } }
}
type Style = {
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strikethrough?: boolean
  baselineOffset?: string
  link?: { url?: string }
  foregroundColor?: Color
  backgroundColor?: Color
}
type Embedded = {
  title?: string
  description?: string
  imageProperties?: { contentUri?: string }
}
type Paragraph = {
  paragraphStyle?: { namedStyleType?: string; alignment?: string }
  bullet?: { listId: string; nestingLevel?: number }
  positionedObjectIds?: string[]
  elements?: Array<{
    textRun?: { content: string; textStyle?: Style }
    inlineObjectElement?: { inlineObjectId: string; textStyle?: Style }
    richLink?: { richLinkProperties?: { title?: string; uri?: string } }
  }>
}
export type Structural = {
  paragraph?: Paragraph
  table?: {
    tableRows?: Array<{
      tableCells?: Array<{
        content?: Structural[]
        tableCellStyle?: { columnSpan?: number; rowSpan?: number }
      }>
    }>
  }
  tableOfContents?: { content?: Structural[] }
}
type Body = {
  body?: { content?: Structural[] }
  lists?: Record<
    string,
    { listProperties?: { nestingLevels?: Array<{ glyphType?: string }> } }
  >
  inlineObjects?: Record<
    string,
    { inlineObjectProperties?: { embeddedObject?: Embedded } }
  >
  positionedObjects?: Record<
    string,
    { positionedObjectProperties?: { embeddedObject?: Embedded } }
  >
}
export type DocsTab = {
  title: string
  documentTab?: Body
  childTabs?: DocsTab[]
}
export type UploadImage = {
  name: string
  filename: string
  mimeType: string
  base64: string
  description?: string
}
export type ImportedDoc = {
  blocks: RichBlock[]
  uploads: UploadImage[]
  warnings: string[]
}

function hex(color?: Color) {
  const rgb = color?.color?.rgbColor
  if (!rgb) return
  return (
    '#' +
    [rgb.red, rgb.green, rgb.blue]
      .map((n) =>
        Math.round((n || 0) * 255)
          .toString(16)
          .padStart(2, '0')
      )
      .join('')
  )
}
function append(
  block: TextBlock,
  text: string,
  style: Style = {},
  warnings: Set<string>
) {
  if (!text) return
  const range = { offset: block.text.length, length: text.length }
  block.text += text
  const fg = hex(style.foregroundColor),
    bg = hex(style.backgroundColor)
  for (const name of [
    style.bold && 'BOLD',
    style.italic && 'ITALIC',
    style.underline && 'UNDERLINE',
    style.strikethrough && 'STRIKETHROUGH',
    style.baselineOffset === 'SUPERSCRIPT' && 'SUP',
    style.baselineOffset === 'SUBSCRIPT' && 'SUB',
    fg && 'FONT_COLOR_' + fg,
    bg && 'BACKGROUND_COLOR_' + bg,
  ]) {
    if (name) (block.styles ??= []).push({ ...range, style: name })
  }
  if (style.link) {
    const link = safeContentUrl.safeParse(style.link.url)
    if (link.success) (block.links ??= []).push({ ...range, url: link.data })
    else warnings.add('無法匯入的內部或非 HTTP(S) 連結已保留顯示文字。')
  }
}

// contentUri is a temporary credential. Never forward OAuth headers, blindly follow
// redirects, fetch sourceUri, or put the URL into a preview, ticket or log.
async function download(
  uri: string,
  name: string,
  signal: AbortSignal
): Promise<UploadImage> {
  const invalid = new ToolError('DOC_IMAGE')
  let url
  try {
    url = new URL(uri)
  } catch {
    throw invalid
  }
  const docsImage =
    url.hostname === 'docs.google.com' &&
    /^[/]docs-images-rt[/][A-Za-z0-9_=-]+$/.test(url.pathname)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    (!docsImage &&
      !/^(?:[a-z0-9-]+\.)+googleusercontent\.com$/.test(url.hostname))
  )
    throw invalid
  const options = {
    redirect: docsImage ? 'manual' : 'error',
    credentials: 'omit',
    cache: 'no-store',
    signal,
  } as const
  let response = await fetch(url.href, options)
  // Google Docs may issue one signed redirect to its image CDN.
  if (docsImage && response.status === 302) {
    const location = response.headers.get('location')
    await response.body?.cancel()
    if (!location) throw invalid
    const target = new URL(location)
    if (
      target.protocol !== 'https:' ||
      target.username ||
      target.password ||
      target.port ||
      !/^lh[0-9]+-rt[.]googleusercontent[.]com$/.test(target.hostname)
    )
      throw invalid
    response = await fetch(target.href, { ...options, redirect: 'error' })
  }
  const mimeType = response.headers
    .get('content-type')
    ?.split(';')[0]
    .trim()
    .toLowerCase()
  if (
    !response.ok ||
    !response.body ||
    !mimeType ||
    !['image/png', 'image/jpeg', 'image/webp'].includes(mimeType)
  ) {
    await response.body?.cancel()
    throw invalid
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > 5 * 1024 * 1024) {
      await reader.cancel()
      throw invalid
    }
    chunks.push(value)
  }
  const upload = {
    name: name.slice(0, 500),
    mimeType,
    filename: 'docs.' + mimeType.slice(6),
    base64: Buffer.concat(chunks).toString('base64'),
  }
  photoUpload(upload)
  return upload
}

export async function importDocs(
  tabs: DocsTab[],
  name: string
): Promise<ImportedDoc> {
  const warnings = new Set<string>()
  const uploads: UploadImage[] = []
  const assets = new Map<string, string>(),
    uris = new Map<string, string>()
  const signal = AbortSignal.timeout(40000)
  let bytes = 0,
    occurrences = 0
  async function image(
    obj: Embedded | undefined,
    align: TextBlock['textAlign'],
    style?: Style
  ): Promise<RichBlock> {
    const uri = obj?.imageProperties?.contentUri
    if (!uri) throw new ToolError('DOC_IMAGE')
    if (++occurrences > 50) throw new ToolError('DOC_LIMIT')
    let photoId = uris.get(uri)
    if (!photoId) {
      const upload = await download(
        uri,
        obj?.title?.trim() || name + ' · 圖 ' + occurrences,
        signal
      ).catch(() => {
        throw new ToolError('DOC_IMAGE')
      })
      const digest = hash(upload.base64)
      photoId = assets.get(digest)
      if (!photoId) {
        bytes += Buffer.byteLength(upload.base64, 'base64')
        if (bytes > 16 * 1024 * 1024 || uploads.length >= 20)
          throw new ToolError('DOC_LIMIT')
        uploads.push(upload)
        // One-based references are local to this import. Resolve all of them
        // to IDs returned by upload_photo before invoking create_post_draft.
        photoId = String(uploads.length)
        assets.set(digest, photoId)
      }
      uris.set(uri, photoId)
    }
    const link = safeContentUrl.safeParse(style?.link?.url)
    return {
      type: 'image',
      photoId,
      alignment: align === 'left' || align === 'right' ? align : 'center',
      caption: obj?.description?.trim() || obj?.title?.trim() || '',
      ...(link.success ? { linkUrl: link.data } : {}),
    }
  }

  async function convert(
    items: Structural[],
    body: Body
  ): Promise<RichBlock[]> {
    const out: RichBlock[] = []
    for (const item of items) {
      if (item.table) {
        const rows: RichBlock[][][] = []
        // Draft tables have no spans. Reserve covered positions so later
        // cells remain in the same column when a merged cell is expanded.
        const coveredUntil: number[] = []
        for (const row of item.table.tableRows || []) {
          const cells: RichBlock[][] = []
          const padCovered = () => {
            while (coveredUntil[cells.length] > rows.length)
              cells.push([{ type: 'paragraph', text: '' }])
          }
          for (const cell of row.tableCells || []) {
            padCovered()
            const contents = await convert(cell.content || [], body)
            const cols = cell.tableCellStyle?.columnSpan || 1
            const span = cell.tableCellStyle?.rowSpan || 1
            if (cols > 50 || span > 200 || cells.length + cols > 50)
              throw new ToolError('DOC_LIMIT')
            if (cols > 1 || span > 1)
              warnings.add('合併儲存格將以一般儲存格呈現。')
            for (let c = 0; c < cols; c++) {
              coveredUntil[cells.length] = rows.length + span
              cells.push(
                c === 0 && contents.length
                  ? contents
                  : [{ type: 'paragraph', text: '' }]
              )
            }
          }
          padCovered()
          if (cells.length) rows.push(cells)
        }
        if (!rows.length) continue
        if (
          rows.some((row) =>
            row.some((cell) =>
              cell.some((b) => b.type === 'table' || b.type === 'image')
            )
          )
        ) {
          warnings.add(
            '含圖片或巢狀表格的表格已按儲存格順序展開，以保留圖片與圖說。'
          )
          out.push(...rows.flat(2))
        } else {
          const width = Math.max(...rows.map((r) => r.length))
          if (width > 50 || rows.length * width > 1000)
            throw new ToolError('DOC_LIMIT')
          for (const row of rows)
            while (row.length < width)
              row.push([{ type: 'paragraph', text: '' }])
          out.push({ type: 'table', rows: rows as TextBlock[][][] })
        }
        continue
      }
      if (item.tableOfContents) {
        out.push(...(await convert(item.tableOfContents.content || [], body)))
        continue
      }
      const p = item.paragraph
      if (!p) continue
      const heading = p.paragraphStyle?.namedStyleType || ''
      const alignment = p.paragraphStyle?.alignment
      const align =
        alignment === 'CENTER'
          ? 'center'
          : alignment === 'END'
          ? 'right'
          : alignment === 'START'
          ? 'left'
          : alignment === 'JUSTIFIED'
          ? 'justify'
          : undefined
      const newBlock = (): TextBlock => {
        const base = { text: '', textAlign: align } as const
        if (p?.bullet) {
          const depth = p.bullet.nestingLevel || 0
          const glyph =
            body.lists?.[p.bullet.listId]?.listProperties?.nestingLevels?.[
              depth
            ]?.glyphType
          return {
            ...base,
            type: 'list_item',
            depth,
            ordered:
              !!glyph && glyph !== 'GLYPH_TYPE_UNSPECIFIED' && glyph !== 'NONE',
          }
        }
        if (/^HEADING_[1-6]$|^TITLE$|^SUBTITLE$/.test(heading)) {
          const level =
            heading === 'HEADING_3' || heading === 'SUBTITLE'
              ? '3'
              : /^HEADING_[456]$/.test(heading)
              ? '4'
              : '2'
          return { ...base, type: 'heading', level }
        }
        return { ...base, type: 'paragraph' }
      }
      let block = newBlock()
      const start = out.length
      for (const id of p.positionedObjectIds || []) {
        warnings.add('浮動圖片放在所屬段落前，請核對位置。')
        out.push(
          await image(
            body.positionedObjects?.[id]?.positionedObjectProperties
              ?.embeddedObject,
            align
          )
        )
      }
      const elements = p.elements || []
      for (const [i, el] of elements.entries()) {
        if (el.inlineObjectElement) {
          if (block.text.trim()) {
            out.push(block)
            block = newBlock()
          } else block = newBlock()
          const { inlineObjectId, textStyle } = el.inlineObjectElement
          out.push(
            await image(
              body.inlineObjects?.[inlineObjectId]?.inlineObjectProperties
                ?.embeddedObject,
              align,
              textStyle
            )
          )
        } else if (el.textRun) {
          const { content, textStyle } = el.textRun
          append(
            block,
            i === elements.length - 1 ? content.replace(/\n$/, '') : content,
            textStyle,
            warnings
          )
        } else if (el.richLink?.richLinkProperties) {
          const { uri, title } = el.richLink.richLinkProperties
          append(block, title || uri || '', { link: { url: uri } }, warnings)
        } else warnings.add('文件中有編輯器未支援的特殊元素，請比對原稿。')
      }
      const last = out[out.length - 1]
      if (
        last?.type === 'image' &&
        !last.captionBlock &&
        block.type === 'paragraph' &&
        block.text.length <= 2000 &&
        (/^\s*(?:圖說|圖注|圖註|圖片來源|攝影|照片來源|圖\s*\d*|Fig(?:ure)?\.?\s*\d+|Photo(?: credit)?)\s*[:：、.\s]/i.test(
          block.text
        ) ||
          (block.text.trim() && block.text.trim() === last.caption) ||
          (block.text.trim() &&
            block.text.length <= 300 &&
            (/(?:攝影|圖片來源|照片提供|圖片提供|圖源|供圖)\s*[：:]/.test(
              block.text
            ) ||
              (block.textAlign === 'center' &&
                block.styles?.some((s) => s.style === 'ITALIC')))))
      ) {
        last.caption = block.text
        last.captionBlock = block
      } else if (block.text.trim() || start === out.length) out.push(block)
    }
    return out
  }
  const blocks: RichBlock[] = []
  async function visit(list: DocsTab[], titles: boolean) {
    for (const tab of list) {
      if (titles && tab.title)
        blocks.push({ type: 'heading', level: '2', text: tab.title })
      const body = tab.documentTab || {}
      blocks.push(...(await convert(body.body?.content || [], body)))
      await visit(tab.childTabs || [], true)
    }
  }
  await visit(tabs, tabs.length > 1 || !!tabs[0]?.childTabs?.length)
  const result = contentBlocks.safeParse(blocks)
  if (!result.success) throw new ToolError('DOC_LIMIT')
  for (const b of result.data)
    if (b.type === 'image' && b.caption) {
      const upload = uploads[Number(b.photoId) - 1]
      upload.description ??= b.caption
    }
  return { blocks: result.data, uploads, warnings: [...warnings] }
}
