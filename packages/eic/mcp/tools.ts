import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import {
  editorialSchemas,
  editorialDescriptions,
  editorialWrite,
  editorialAllowed,
  executeEditorialRead,
  executeEditorialWrite,
} from './editorial'
import type { KeystoneContext } from '@keystone-6/core/types'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { equal, hash, sign, randomToken } from './crypto'
import type { Identity } from './provider'
import { ToolError } from './errors'
import {
  postSchemas,
  executeDraft,
  publishingTool,
  publishingRole,
  postVersion,
  POST_VERSION_FIELDS,
  DraftRunner,
} from './drafts'
import {
  aiSchemas,
  aiAvailable,
  aiRoleAllowed,
  executeAi,
  AiTool,
} from './advanced-tools'
import type { McpConfig } from './config'
import type { Store } from './store'
import { PostSchedule, scheduleKey } from './schedule-store'
import {
  submissionSchemas,
  submissionDescriptions,
  submissionAllowed,
  submissionAvailable,
  executeSubmission,
} from './submission-tools'
export { ToolError } from './errors'
export type ToolRuntime = {
  // Only supplied by the authenticated CMS adapter. Never read from MCP arguments.
  editorDraft?: import('./assistant-model').EditorDraft
  config: McpConfig
  store: Store
  draftRunner?: DraftRunner
}

const id = z.string().regex(/^[1-9][0-9]{0,9}$/)
const page = {
  pageSize: z.number().int().min(1).max(50).default(20),
  cursor: z.string().max(2048).optional(),
}
const nameSearch = z
  .object({ q: z.string().trim().max(500).default(''), ...page })
  .strict()
const schemas = {
  ...submissionSchemas,
  ...editorialSchemas,
  ...aiSchemas,
  ...postSchemas,
  get_current_user: z.object({}).strict(),
  search_posts: z
    .object({
      q: z.string().trim().max(500).default(''),
      state: z
        .enum(['draft', 'published', 'scheduled', 'archived', 'invisible'])
        .optional(),
      order: z.enum(['id_asc', 'publishTime_desc']).optional(),
      from: z.string().datetime().optional(),
      to: z.string().datetime().optional(),
      ...page,
    })
    .strict(),
  get_post: z
    .object({ postId: id, cursor: z.string().max(2048).optional() })
    .strict(),
  search_tags: nameSearch,
  search_photos: nameSearch,
}
export type ToolName = keyof typeof schemas
const descriptors = [
  ...Object.entries(submissionDescriptions).map(([name, description]) => ({
    name,
    description,
  })),
  {
    name: 'compose_article',
    description:
      '依指令整理所提供的文章文字，回傳草稿標題、前言、內文。僅提供建議，不讀取連結或寫入。',
  },
  {
    name: 'assist_post',
    description:
      '讀取可見文章，以 AI 提供純文字摘要（mode=summary）或編輯建議（mode=command，附 instruction）。僅建議，不執行寫入或發布。',
  },
  {
    name: 'suggest_post_tags',
    description:
      '以可讀文章內文呼叫既有 AI 標籤建議，回傳既有與新標籤候選及可能錯字；會使用 AI 配額。不會建立或連結標籤，確認後另用 create_tag／update_post_draft 或 update_post 套用。',
  },
  {
    name: 'update_post',
    description:
      '修改草稿、已發布或已排程文章的內容及圖片／分類／署名關聯，保持狀態與發布時間。已發布文章的修改會影響前台。需 cms:publish；contributor 不可使用。先 get_post 取得 version；changes 省略欄位不變，contentText/contentBlocks 取代整個內文，ID 陣列完整取代。重試沿用 idempotencyKey。',
  },
  {
    name: 'publish_post',
    description:
      '立即發布草稿或提前發布已排程文章，發布時間設為伺服器目前時間。需 cms:publish；contributor 不可使用。傳 postId、expectedVersion、idempotencyKey；版本衝突須重新讀取。操作會讓文章公開，相同請求重試沿用原 key。',
  },
  {
    name: 'schedule_post',
    description:
      '設定或調整草稿／已排程文章的發布時間，需帶時區的未來 ISO 8601 時間（例如 2027-01-01T09:00:00+08:00）。沿用 CMS scheduled 狀態並建立持久排程，由部署的 mcp:publish-due worker 到期執行。需 cms:publish；先 get_post 取得 expectedVersion，重試沿用 idempotencyKey。不能把已發布文章改回排程。',
  },
  ...Object.entries(editorialDescriptions).map(([name, description]) => ({
    name,
    description,
  })),
  {
    name: 'get_current_user',
    description: '取得目前 CMS 使用者與有效權限。',
  },
  {
    name: 'search_posts',
    description:
      '以標題關鍵字查詢可讀文章；editor/contributor 僅查自己建立的文章。預設 ID 遞增。最新已發布文章使用 state=published、order=publishTime_desc，按發布時間及 ID 降冪。',
  },
  {
    name: 'get_post',
    description:
      '讀取可見文章的 version、純文字內文、分類標籤、圖庫關聯及 contentImages 圖片 ID／圖說／區塊位置；非完整富文字匯出。長文章使用 nextCursor 繼續讀取。',
  },
  {
    name: 'search_photos',
    description:
      '依名稱關鍵字 q 搜尋圖庫，省略 q 可瀏覽全部。建立時間由新到舊，同時間按 ID 降冪，無日期置後。回傳 id、name、url、createdAt。取最新一張用 pageSize=1，續查將 nextCursor 傳入 cursor。',
  },
  {
    name: 'search_tags',
    description: '以名稱關鍵字搜尋標籤；contributor 無此權限。',
  },
  {
    name: 'check_tag_similarity',
    description:
      '比對標籤名稱向量，回傳可讀候選及距離。會呼叫既有 AI embedding 服務並產生費用。',
  },
  {
    name: 'find_similar_rss_articles',
    description:
      '以可讀文章的既有標題向量比對近三個月 RSS；不會即時抓取外部網站。',
  },
  {
    name: 'suggest_post_idea',
    description:
      '產生報題建議。第一次提供 input 取得關鍵詞；再次提供相同 input 及 selectedKeywords，取得可讀文章比對與涵蓋面分析。會將輸入及可讀文章摘要送至既有 AI 服務，產生費用。',
  },
  {
    name: 'create_post_draft',
    description:
      '新增草稿。可設定文字、首圖、OG圖、標籤、三層分類、專題、地點、署名與參考資料。contentBlocks 支援段落、標題、清單、引言、表格及圖片，與 contentText 二選一。多筆關聯傳 ID 陣列；idempotencyKey 至少16字元，同一操作重試必須沿用原值，30天內不重複建立。',
  },
  {
    name: 'update_post_draft',
    description:
      '修改草稿文字、圖片與上稿關聯。單筆關聯 null 清除；多筆 ID 陣列完整取代（[] 清空），省略欄位保留。contentBlocks 與 contentText 二選一，皆取代整個內文。只修改草稿；先用 get_post 取得 version，帶入 expectedVersion。changes 中提供的 briefText/contentText 會以純文字取代對應整個富文字欄位（包含格式與媒體）；未提供欄位保留原值。版本衝突須重新讀取，不能盲目重試。相同請求重試沿用 idempotencyKey。',
  },
] as const

function cursorEncode(secret: string, data: unknown): string {
  const raw = Buffer.from(JSON.stringify(data)).toString('base64url')
  return `${raw}.${sign(secret, raw)}`
}
function readCursor(secret: string, value: string, binding: string) {
  const [raw, mac, extra] = value.split('.')
  if (extra !== undefined || !equal(mac || '', sign(secret, raw)))
    throw new ToolError('INVALID_CURSOR')
  let data
  try {
    data = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw new ToolError('INVALID_CURSOR')
  }
  if (data?.binding !== binding) throw new ToolError('INVALID_CURSOR')
  return data
}
function cursorDecode(
  secret: string,
  value: string | undefined,
  binding: string
): number {
  if (!value) return 0
  const data = readCursor(secret, value, binding)
  if (!Number.isSafeInteger(data.position) || data.position < 0)
    throw new ToolError('INVALID_CURSOR')
  return data.position
}
const photoPosition = z.object({
  id,
  createdAt: z.string().datetime().nullable(),
})
const canSearchPhotos = (role: string) =>
  ['admin', 'moderator', 'editor'].includes(role)

async function searchPhotos(
  context: KeystoneContext,
  input: z.infer<typeof nameSearch>,
  secret: string,
  binding: string
) {
  let after: z.infer<typeof photoPosition> | undefined
  if (input.cursor) {
    const result = photoPosition.safeParse(
      readCursor(secret, input.cursor, binding)
    )
    if (!result.success) throw new ToolError('INVALID_CURSOR')
    after = result.data
  }
  const filter = input.q
    ? { name: { contains: input.q, mode: 'insensitive' } }
    : {}
  const query = 'id name createdAt resized { original } imageFile { url }'
  const take = input.pageSize + 1
  // PostgreSQL sorts NULL first for DESC. Read undated legacy photos separately.
  let rows =
    after?.createdAt === null
      ? []
      : await context.query.Photo.findMany({
          query,
          take,
          where: {
            ...filter,
            ...(after
              ? {
                  OR: [
                    { createdAt: { lt: after.createdAt } },
                    {
                      createdAt: { equals: after.createdAt },
                      id: { lt: after.id },
                    },
                  ],
                }
              : { createdAt: { not: { equals: null } } }),
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        })
  if (rows.length < take) {
    rows = rows.concat(
      await context.query.Photo.findMany({
        query,
        take: take - rows.length,
        where: {
          ...filter,
          createdAt: { equals: null },
          ...(after?.createdAt === null ? { id: { lt: after.id } } : {}),
        },
        orderBy: [{ id: 'desc' }],
      })
    )
  }
  const items = rows.slice(0, input.pageSize).map((row) => ({
    id: String(row.id),
    name: String(row.name || '').slice(0, 1000),
    url: row.resized?.original || row.imageFile?.url || null,
    createdAt: row.createdAt,
  }))
  const last = items[items.length - 1]
  return {
    items,
    nextCursor:
      rows.length > input.pageSize
        ? cursorEncode(secret, {
            binding,
            id: last.id,
            createdAt: last.createdAt,
          })
        : null,
  }
}

export function postAccess(identity: Identity) {
  return ['admin', 'moderator'].includes(identity.user.role)
    ? {}
    : { createdBy: { id: { equals: identity.user.id } } }
}
export function plainText(value: unknown): string {
  if (typeof value === 'string') {
    try {
      return plainText(JSON.parse(value))
    } catch {
      return value
    }
  }
  if (
    value &&
    typeof value === 'object' &&
    'blocks' in value &&
    Array.isArray((value as { blocks: unknown }).blocks)
  ) {
    return (value as { blocks: Array<{ text?: unknown }> }).blocks
      .map((b) => (typeof b?.text === 'string' ? b.text : ''))
      .join('\n')
  }
  return ''
}

function contentImages(
  value: unknown
): Array<{ blockIndex: number; photoId: string; caption: string }> {
  if (typeof value === 'string') {
    try {
      return contentImages(JSON.parse(value))
    } catch {
      return []
    }
  }
  if (!value || typeof value !== 'object') return []
  const raw = value as {
    blocks?: Array<{ entityRanges?: Array<{ key: number }> }>
    entityMap?: Record<
      string,
      { type?: string; data?: { id?: unknown; desc?: unknown } }
    >
  }
  return (raw.blocks || [])
    .flatMap((block, blockIndex) => {
      const key = block.entityRanges?.[0]?.key
      const entity = key === undefined ? undefined : raw.entityMap?.[key]
      return entity?.type?.toLowerCase() === 'image'
        ? [
            {
              blockIndex,
              photoId: String(entity.data?.id || ''),
              caption: String(entity.data?.desc || '').slice(0, 2000),
            },
          ]
        : []
    })
    .slice(0, 100)
}

export async function executeTool(
  name: string,
  args: unknown,
  context: KeystoneContext,
  identity: Identity,
  secret: string,
  runtime?: ToolRuntime
): Promise<Record<string, unknown>> {
  if (!identity.scopes.includes('cms:read')) throw new ToolError('FORBIDDEN')
  if (!Object.prototype.hasOwnProperty.call(schemas, name))
    throw new ToolError('UNKNOWN_TOOL')
  const parsed = schemas[name as ToolName].safeParse(args ?? {})
  if (!parsed.success) throw new ToolError('INVALID_ARGUMENTS')
  if (Object.prototype.hasOwnProperty.call(submissionSchemas, name)) {
    if (!submissionAvailable(name)) throw new ToolError('FEATURE_DISABLED')
    return executeSubmission(
      name as keyof typeof submissionSchemas,
      parsed.data,
      context,
      identity,
      runtime?.editorDraft
    )
  }
  const ai = Object.prototype.hasOwnProperty.call(aiSchemas, name)
  const write =
    Object.prototype.hasOwnProperty.call(postSchemas, name) ||
    editorialWrite(name)
  if (name in editorialSchemas && !editorialAllowed(name, identity.user.role))
    throw new ToolError('FORBIDDEN')
  if (
    publishingTool(name) &&
    (!identity.scopes.includes('cms:publish') ||
      !publishingRole(identity.user.role))
  )
    throw new ToolError('FORBIDDEN')
  if (ai || write) {
    const scope = ai ? 'cms:ai' : 'cms:write'
    if (!identity.scopes.includes(scope)) throw new ToolError('FORBIDDEN')
    if (
      !runtime ||
      !(ai ? runtime.config.aiEnabled : runtime.config.writeEnabled)
    )
      throw new ToolError('FEATURE_DISABLED')
    if (ai && !aiRoleAllowed(name, identity.user.role))
      throw new ToolError('FORBIDDEN')
    if (ai && !aiAvailable(name)) throw new ToolError('FEATURE_DISABLED')
    const key = `tool:${ai ? 'ai' : 'write'}:${hash(identity.user.id)}`
    if (!(await runtime.store.rate(`rate:${key}`, ai ? 10 : 30, 900)))
      throw new ToolError('RATE_LIMITED')
    const owner = randomToken()
    if (!(await runtime.store.reserve(`lease:${key}`, owner, 120)))
      throw new ToolError('BUSY')
    const operation = Promise.resolve()
      .then<Record<string, unknown>>(() => {
        if (ai)
          return executeAi(
            name as AiTool,
            parsed.data,
            context,
            identity,
            runtime.editorDraft
          )
        if (!runtime.draftRunner) throw new ToolError('FEATURE_DISABLED')
        if (editorialWrite(name))
          return executeEditorialWrite(
            name,
            parsed.data,
            identity,
            runtime.draftRunner
          )
        return executeDraft(
          name as keyof typeof postSchemas,
          parsed.data as Parameters<typeof executeDraft>[1],
          identity,
          runtime.draftRunner
        )
      })
      .finally(() =>
        runtime.store.release(`lease:${key}`, owner).catch(() => undefined)
      )
    // On AI timeout the lease stays held until the underlying request settles.
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new ToolError(
                  ai ? 'UPSTREAM_TIMEOUT' : 'WRITE_TIMEOUT_RETRY_SAME_KEY'
                )
              ),
            50000
          )
        }),
      ])
    } catch (error) {
      if (error instanceof ToolError) throw error
      const code = (error as { extensions?: { code?: string } })?.extensions
        ?.code
      throw new ToolError(
        ['FORBIDDEN', 'KS_ACCESS_DENIED', 'KS_FILTER_DENIED'].includes(
          code || ''
        )
          ? 'FORBIDDEN'
          : code === 'FEATURE_DISABLED'
          ? 'FEATURE_DISABLED'
          : [
              'KS_USER_INPUT_ERROR',
              'KS_VALIDATION_FAILURE',
              'KS_RELATIONSHIP_ERROR',
            ].includes(code || '')
          ? 'VALIDATION_FAILED'
          : ai
          ? 'UPSTREAM_ERROR'
          : 'WRITE_FAILED'
      )
    } finally {
      clearTimeout(timer)
    }
  }
  if (name in editorialSchemas)
    return executeEditorialRead(name, parsed.data, context, identity)
  if (name === 'get_current_user')
    return {
      id: identity.user.id,
      name: identity.user.name,
      role: identity.user.role,
      scopes: identity.scopes,
    }
  const bindingBase = {
    name,
    userId: identity.user.id,
    role: identity.user.role,
    grant: identity.grantKey,
  }
  if (name === 'get_post') {
    const input = parsed.data as z.infer<typeof schemas.get_post>
    const rows = await context.query.Post.findMany({
      where: { AND: [{ id: { equals: input.postId } }, postAccess(identity)] },
      take: 1,
      query:
        POST_VERSION_FIELDS +
        (identity.user.role === 'contributor'
          ? ''
          : ' relatedPosts(take: 100, orderBy: { id: asc }) { id }') +
        (identity.user.role === 'contributor'
          ? ''
          : ' tags(take: 100, orderBy: { id: asc }) { id name } categories(take: 100, orderBy: { id: asc }) { id name } section { id name } classify { id name } topic { id title } heroImage { id name imageFile { url } } ogImage { id name } locations(take: 100, orderBy: { id: asc }) { id name } reporters(take: 100, orderBy: { id: asc }) { id name } stringers(take: 100, orderBy: { id: asc }) { id name } translators(take: 100, orderBy: { id: asc }) { id name } reviewers(take: 100, orderBy: { id: asc }) { id name } writers(take: 100, orderBy: { id: asc }) { id name } sources(take: 100, orderBy: { id: asc }) { id name }'),
    })
    if (!rows.length) throw new ToolError('NOT_FOUND')
    const row = rows[0],
      text = plainText(row.content)
    const relatedPosts = row.relatedPosts?.length
      ? await context.query.Post.findMany({
          where: {
            AND: [
              {
                id: {
                  in: row.relatedPosts.map((post: { id: string }) => post.id),
                },
              },
              postAccess(identity),
            ],
          },
          take: 100,
          query: 'id title',
        })
      : []
    const binding = hash(
      JSON.stringify({
        ...bindingBase,
        postId: input.postId,
        content: hash(text),
      })
    )
    const position = cursorDecode(secret, input.cursor, binding)
    if (position > text.length) throw new ToolError('INVALID_CURSOR')
    const end = position + 8000,
      truncated = end < text.length
    const schedule = await runtime?.store.get<PostSchedule>(
      scheduleKey(input.postId)
    )
    const publicationSchedule =
      schedule &&
      row.state === 'scheduled' &&
      Date.parse(row.publishTime) === Date.parse(schedule.payload.publishTime)
        ? {
            status: schedule.payload.status,
            publishTime: schedule.payload.publishTime,
          }
        : null
    return {
      id: row.id,
      version: postVersion(row),
      title: String(row.title || '').slice(0, 1000),
      subtitle: String(row.subtitle || '').slice(0, 1000),
      state: row.state,
      publishTime: row.publishTime,
      publicationSchedule,
      briefText: plainText(row.brief).slice(0, 4000),
      briefTruncated: plainText(row.brief).length > 4000,
      tags: row.tags || [],
      categories: row.categories || [],
      section: row.section,
      classify: row.classify,
      topic: row.topic,
      heroImage: row.heroImage,
      ogImage: row.ogImage,
      locations: row.locations,
      reporters: row.reporters,
      stringers: row.stringers,
      translators: row.translators,
      reviewers: row.reviewers,
      writers: row.writers,
      sources: row.sources,
      relatedPosts,
      otherByline: row.otherByline,
      style: row.style,
      citationsText: plainText(row.citations).slice(0, 8000),
      contentImages: contentImages(row.content),
      contentText: text.slice(position, end),
      representation: 'plain_text_without_media',
      truncated,
      nextCursor: truncated
        ? cursorEncode(secret, { binding, position: end })
        : null,
    }
  }
  if (name === 'search_posts') {
    const input = parsed.data as z.infer<typeof schemas.search_posts>
    if (input.from && input.to && Date.parse(input.from) > Date.parse(input.to))
      throw new ToolError('INVALID_ARGUMENTS')
    const binding = hash(
      JSON.stringify({
        ...bindingBase,
        q: input.q,
        state: input.state,
        order: input.order,
        from: input.from,
        to: input.to,
      })
    )
    const newest = input.order === 'publishTime_desc'
    const boundary = []
    if (!newest) {
      boundary.push({
        id: { gt: String(cursorDecode(secret, input.cursor, binding)) },
      })
    } else if (input.cursor) {
      const after = z
        .object({ id, publishTime: z.string().datetime() })
        .safeParse(readCursor(secret, input.cursor, binding))
      if (!after.success) throw new ToolError('INVALID_CURSOR')
      boundary.push({
        OR: [
          { publishTime: { lt: after.data.publishTime } },
          {
            publishTime: { equals: after.data.publishTime },
            id: { lt: after.data.id },
          },
        ],
      })
    }
    const where = {
      AND: [
        postAccess(identity),
        ...boundary,
        ...(input.q
          ? [{ title: { contains: input.q, mode: 'insensitive' } }]
          : []),
        ...(input.state ? [{ state: { equals: input.state } }] : []),
        ...(input.from || input.to
          ? [
              {
                publishTime: {
                  ...(input.from ? { gte: input.from } : {}),
                  ...(input.to ? { lte: input.to } : {}),
                },
              },
            ]
          : []),
      ],
    }
    const rows = await context.query.Post.findMany({
      where,
      take: input.pageSize + 1,
      orderBy: newest
        ? [{ publishTime: 'desc' }, { id: 'desc' }]
        : [{ id: 'asc' }],
      query: 'id title state publishTime brief',
    })
    const items = rows.slice(0, input.pageSize).map((row) => ({
      id: row.id,
      title: String(row.title || '').slice(0, 1000),
      state: row.state,
      publishTime: row.publishTime,
      summary: plainText(row.brief).slice(0, 250),
    }))
    const last = items[items.length - 1]
    return {
      items,
      nextCursor:
        rows.length > input.pageSize
          ? cursorEncode(
              secret,
              newest
                ? {
                    binding,
                    id: String(last.id),
                    publishTime: last.publishTime,
                  }
                : {
                    binding,
                    position: Number(last.id),
                  }
            )
          : null,
    }
  }
  if (identity.user.role === 'contributor') throw new ToolError('FORBIDDEN')
  const input = parsed.data as z.infer<typeof nameSearch>
  const binding = hash(JSON.stringify({ ...bindingBase, q: input.q }))
  if (name === 'search_photos') {
    if (!canSearchPhotos(identity.user.role)) throw new ToolError('FORBIDDEN')
    return searchPhotos(context, input, secret, binding)
  }
  const position = cursorDecode(secret, input.cursor, binding)
  const rows = await context.query.Tag.findMany({
    where: {
      id: { gt: String(position) },
      ...(input.q ? { name: { contains: input.q, mode: 'insensitive' } } : {}),
    },
    take: input.pageSize + 1,
    orderBy: [{ id: 'asc' }],
    query: 'id name',
  })
  const items = rows
    .slice(0, input.pageSize)
    .map((row) => ({ id: row.id, name: String(row.name || '').slice(0, 1000) }))
  return {
    items,
    nextCursor:
      rows.length > input.pageSize
        ? cursorEncode(secret, {
            binding,
            position: Number(items[items.length - 1].id),
          })
        : null,
  }
}

export function toolDefinitions(include: (name: string) => boolean) {
  return descriptors
    .filter((t) => include(t.name))
    .map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: {
        ...zodToJsonSchema(
          schemas[t.name as ToolName] as unknown as Parameters<
            typeof zodToJsonSchema
          >[0],
          {
            target: 'jsonSchema7',
            $refStrategy: 'none',
          }
        ),
        type: 'object' as const,
      },
      annotations: {
        readOnlyHint: !(
          Object.prototype.hasOwnProperty.call(postSchemas, t.name) ||
          editorialWrite(t.name)
        ),
        destructiveHint: t.name.startsWith('update_') || publishingTool(t.name),
        idempotentHint: true,
        openWorldHint: Object.prototype.hasOwnProperty.call(aiSchemas, t.name),
      },
      securitySchemes: [{ type: 'oauth2', scopes: scopesFor(t.name) }],
      _meta: {
        securitySchemes: [{ type: 'oauth2', scopes: scopesFor(t.name) }],
      },
    }))
}

export function createMcpServer(
  context: KeystoneContext,
  identity: Identity,
  secret: string,
  runtime?: ToolRuntime
) {
  const server = new Server(
    { name: 'eic-cms', version: '1.0.0' },
    { capabilities: { tools: {} } }
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolDefinitions((name) => toolVisible(name, identity, runtime)),
  }))
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const start = Date.now(),
      requestId = randomToken()
    let outcome = 'success'
    try {
      const result = await executeTool(
        request.params.name,
        request.params.arguments,
        context,
        identity,
        secret,
        runtime
      )
      const text = JSON.stringify(result)
      if (Buffer.byteLength(text) > 128 * 1024)
        throw new ToolError('RESULT_TOO_LARGE')
      return {
        content: [{ type: 'text' as const, text }],
        structuredContent: result,
      }
    } catch (error) {
      outcome = error instanceof ToolError ? error.code : 'INTERNAL_ERROR'
      return {
        isError: true,
        content: [
          {
            type: 'text' as const,
            text: error instanceof ToolError ? error.code : 'INTERNAL_ERROR',
          },
        ],
      }
    } finally {
      console.info('[MCP tool]', {
        requestId,
        outcome,
        userId: identity.user.id,
        clientIdHash: hash(identity.clientId),
        grantHash: hash(identity.grantKey),
        tool: Object.prototype.hasOwnProperty.call(schemas, request.params.name)
          ? request.params.name
          : 'unknown',
        durationMs: Date.now() - start,
      })
    }
  })
  return server
}

export function scopesFor(name: string): string[] {
  return [
    'cms:read',
    ...(Object.prototype.hasOwnProperty.call(aiSchemas, name)
      ? ['cms:ai']
      : []),
    ...(Object.prototype.hasOwnProperty.call(postSchemas, name) ||
    editorialWrite(name)
      ? ['cms:write']
      : []),
    ...(publishingTool(name) ? ['cms:publish'] : []),
  ]
}
export function toolVisible(
  name: string,
  identity: Identity,
  runtime?: ToolRuntime
) {
  if (Object.prototype.hasOwnProperty.call(submissionSchemas, name))
    return (
      identity.scopes.includes('cms:read') &&
      submissionAllowed(name, identity.user.role) &&
      submissionAvailable(name)
    )
  if (publishingTool(name) && !publishingRole(identity.user.role)) return false
  if (!scopesFor(name).every((scope) => identity.scopes.includes(scope)))
    return false
  if (Object.prototype.hasOwnProperty.call(aiSchemas, name))
    return (
      !!runtime?.config.aiEnabled &&
      aiAvailable(name) &&
      aiRoleAllowed(name, identity.user.role)
    )
  if (name in editorialSchemas && !editorialAllowed(name, identity.user.role))
    return false
  if (
    Object.prototype.hasOwnProperty.call(postSchemas, name) ||
    editorialWrite(name)
  )
    return !!runtime?.config.writeEnabled && !!runtime.draftRunner
  if (name === 'search_photos') return canSearchPhotos(identity.user.role)
  return name !== 'search_tags' || identity.user.role !== 'contributor'
}
