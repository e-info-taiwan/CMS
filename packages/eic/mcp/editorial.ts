import { Readable } from 'stream'
// @ts-expect-error graphql-upload 15 exposes a JavaScript Upload class without declarations.
import Upload from 'graphql-upload/Upload.js'
import { imageSize } from 'image-size'
import { z } from 'zod'
import type { KeystoneContext } from '@keystone-6/core/types'
import type { Identity } from './provider'
import type { DraftRunner } from './drafts'
import { hash } from './crypto'
import { ToolError } from './errors'
import { PostgresStore } from './store'

export const itemId = z.string().regex(/^[1-9][0-9]{0,9}$/)
export const itemIds = z
  .array(itemId)
  .max(100)
  .refine((v) => new Set(v).size === v.length)
export const idempotencyKey = z
  .string()
  .min(16)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/)
export const expectedVersion = z.string().regex(/^[a-f0-9]{64}$/)
const name = z.string().trim().min(1).max(500)
const description = z.string().max(4000)
const slug = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9]+$/)
const sortOrder = z.number().int().min(-2147483648).max(2147483647)
const imageId = itemId.nullable()
const taxonomyFields = { name, slug, sortOrder }
const bannerFields = {
  description,
  heroImageId: imageId,
  style: z.enum(['default', 'column']),
}
const fieldSets = {
  tag: {
    name,
    brief: description,
    heroImageId: imageId,
    isFeatured: z.boolean(),
    sortOrder,
  },
  section: { ...taxonomyFields, ...bannerFields, showInHeader: z.boolean() },
  category: {
    ...taxonomyFields,
    ...bannerFields,
    sectionId: itemId.nullable(),
    heroImageCaption: description,
  },
  classify: { ...taxonomyFields, categoryId: itemId.nullable() },
  author: { name, bio: description, imageId },
  location: { name },
  photo: { name, description, tagIds: itemIds },
}
export const PHOTO_FIELDS =
  'id name description updatedAt imageFile { id url width height filesize extension } resized { original w480 w800 w1200 w1600 w2400 } resizedWebp { original w480 w800 w1200 w1600 w2400 }'
const resources = {
  tag: {
    list: 'Tag',
    fields: 'id name brief isFeatured sortOrder updatedAt heroImage { id }',
  },
  section: {
    list: 'Section',
    fields:
      'id name slug description style showInHeader sortOrder updatedAt heroImage { id }',
  },
  category: {
    list: 'Category',
    fields:
      'id name slug description style sortOrder heroImageCaption updatedAt section { id name } heroImage { id }',
  },
  classify: {
    list: 'Classify',
    fields: 'id name slug sortOrder updatedAt category { id name }',
  },
  photo: {
    list: 'Photo',
    fields: PHOTO_FIELDS + ' tags(take: 100, orderBy: { id: asc }) { id name }',
  },
  author: { list: 'Author', fields: 'id name bio updatedAt image { id }' },
  location: { list: 'Location', fields: 'id name updatedAt' },
  topic: { list: 'Topic', fields: 'id title updatedAt' },
} as const
type Kind = keyof typeof resources
const kind = z.enum([
  'tag',
  'section',
  'category',
  'classify',
  'photo',
  'author',
  'location',
  'topic',
])
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024
export const editorialSchemas: Record<string, z.ZodTypeAny> = {
  search_editorial_items: z
    .object({
      kind,
      q: z.string().trim().max(500).default(''),
      afterId: itemId.optional(),
      pageSize: z.number().int().min(1).max(50).default(20),
    })
    .strict(),
  get_editorial_item: z.object({ kind, id: itemId }).strict(),
  upload_photo: z
    .object({
      ...fieldSets.photo,
      description: description.optional(),
      tagIds: itemIds.optional(),
      filename: z
        .string()
        .min(1)
        .max(200)
        .regex(/^[^/\\]+\.(?:jpe?g|png|webp)$/i)
        .refine((value) =>
          [...value].every((char) => char.charCodeAt(0) >= 32)
        ),
      mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
      base64: z
        .string()
        .min(4)
        .max(4 * Math.ceil(MAX_PHOTO_BYTES / 3)),
      idempotencyKey,
    })
    .strict(),
}
for (const [entity, fields] of Object.entries(fieldSets)) {
  const patch = z.object(fields).partial().strict()
  if (entity !== 'photo') {
    editorialSchemas[`create_${entity}`] = patch
      .extend({
        name,
        idempotencyKey,
        ...(['section', 'category', 'classify'].includes(entity)
          ? { slug }
          : {}),
      })
      .strict()
  }
  editorialSchemas[`update_${entity}`] = z
    .object({
      id: itemId,
      expectedVersion,
      idempotencyKey,
      changes: patch.refine((v) => Object.keys(v).length > 0),
    })
    .strict()
}
export const editorialWrite = (tool: string) =>
  tool in editorialSchemas &&
  !tool.startsWith('search_') &&
  !tool.startsWith('get_')
export function editorialAllowed(tool: string, role: string) {
  return (
    ['admin', 'moderator', 'editor'].includes(role) &&
    (!['create_author', 'update_author'].includes(tool) || role !== 'editor')
  )
}
export const editorialDescriptions: Record<string, string> = {
  search_editorial_items:
    '查詢照片、標籤、大／中／小分類、作者、地點或專題。依 ID 遞增分頁，將 nextAfterId 傳入 afterId。回傳 version 供更新使用。',
  get_editorial_item:
    '以 kind 與 id 讀取可用的上稿資料及 version。更新前先讀取，版本衝突時重新讀取。',
  upload_photo:
    '上傳 JPEG、PNG 或 WebP 照片到 CMS 圖庫，回傳照片 ID、網址及 version。base64 必須為實際檔案位元組的標準 base64（不含 data: 前綴），上限 5 MiB、40 MP；不可把本機路徑當作檔案內容。重試沿用 idempotencyKey。',
}
for (const tool of Object.keys(editorialSchemas)) {
  if (!editorialDescriptions[tool])
    editorialDescriptions[tool] = tool.startsWith('create_')
      ? `新增 ${tool.slice(
          7
        )}。沿用 CMS 權限和驗證；重試沿用 idempotencyKey。分類 slug 只接受英數字。`
      : `更新 ${tool.slice(
          7
        )} 共用資料，可能影響所有使用該資料的文章。先讀取 version 並帶入 expectedVersion；changes 只更新指定欄位。關聯 ID 的 null 表示清除，tagIds 為完整取代（[] 清空）。重試沿用 idempotencyKey。`
}
export const relationFields: Record<
  string,
  { field: string; list: string; many?: boolean }
> = {
  heroImageId: { field: 'heroImage', list: 'Photo' },
  ogImageId: { field: 'ogImage', list: 'Photo' },
  imageId: { field: 'image', list: 'Photo' },
  sectionId: { field: 'section', list: 'Section' },
  categoryId: { field: 'category', list: 'Category' },
  classifyId: { field: 'classify', list: 'Classify' },
  topicId: { field: 'topic', list: 'Topic' },
  tagIds: { field: 'tags', list: 'Tag', many: true },
  categoryIds: { field: 'categories', list: 'Category', many: true },
  locationIds: { field: 'locations', list: 'Location', many: true },
  reporterIds: { field: 'reporters', list: 'Author', many: true },
  stringerIds: { field: 'stringers', list: 'Author', many: true },
  translatorIds: { field: 'translators', list: 'Author', many: true },
  reviewerIds: { field: 'reviewers', list: 'Author', many: true },
  writerIds: { field: 'writers', list: 'Author', many: true },
  sourceIds: { field: 'sources', list: 'Author', many: true },
  relatedPostIds: { field: 'relatedPosts', list: 'Post', many: true },
}
export async function relationshipData(
  context: KeystoneContext,
  input: Record<string, unknown>,
  create: boolean
) {
  const data: Record<string, unknown> = {}
  for (const [key, { field, list, many }] of Object.entries(relationFields)) {
    if (!(key in input)) continue
    const value = input[key]
    const ids = many
      ? (value as string[])
      : value === null
      ? []
      : [value as string]
    if (ids.length) {
      const visible = await context.query[list].findMany({
        where: {
          id: { in: ids },
          ...(list === 'Post' &&
          !['admin', 'moderator'].includes(context.session?.data?.role)
            ? {
                createdBy: {
                  id: { equals: String(context.session?.itemId || '') },
                },
              }
            : {}),
        },
        take: ids.length,
        query: 'id',
      })
      if (visible.length !== ids.length)
        throw new ToolError('RELATED_ITEM_NOT_FOUND')
    }
    data[field] = many
      ? { [create ? 'connect' : 'set']: ids.map((id) => ({ id })) }
      : value === null
      ? create
        ? undefined
        : { disconnect: true }
      : { connect: { id: value } }
  }
  return data
}
export function itemVersion(item: Record<string, unknown>) {
  // Fixed query shapes, sorted relationship IDs, no client-supplied field selection.
  return hash(JSON.stringify(item))
}
async function readItem(context: KeystoneContext, kind: Kind, id: string) {
  const resource = resources[kind]
  const item = await context.query[resource.list].findOne({
    where: { id },
    query: resource.fields,
  })
  if (!item) throw new ToolError('NOT_FOUND')
  return item
}
export async function executeEditorialRead(
  tool: string,
  args: unknown,
  context: KeystoneContext,
  identity: Identity
) {
  if (!editorialAllowed(tool, identity.user.role))
    throw new ToolError('FORBIDDEN')
  const input = editorialSchemas[tool].parse(args)
  const resource = resources[input.kind as Kind]
  if (tool === 'get_editorial_item') {
    const item = await readItem(context, input.kind, input.id)
    return { ...item, version: itemVersion(item) }
  }
  const rows = await context.query[resource.list].findMany({
    where: {
      ...(input.afterId ? { id: { gt: input.afterId } } : {}),
      ...(input.q
        ? {
            [input.kind === 'topic' ? 'title' : 'name']: {
              contains: input.q,
              mode: 'insensitive',
            },
          }
        : {}),
    },
    take: input.pageSize + 1,
    orderBy: [{ id: 'asc' }],
    query: resource.fields,
  })
  const items = rows.slice(0, input.pageSize).map((item) => ({
    id: item.id,
    name: String(item.name ?? item.title ?? '').slice(0, 500),
    version: itemVersion(item),
    ...(item.section ? { section: item.section } : {}),
    ...(item.category ? { category: item.category } : {}),
    ...(item.imageFile ? { imageFile: item.imageFile } : {}),
  }))
  return {
    items,
    nextAfterId:
      rows.length > input.pageSize ? rows[input.pageSize - 1].id : null,
  }
}
export function photoUpload(input: {
  base64: string
  mimeType: string
  filename: string
}) {
  if (
    input.base64.length > 4 * Math.ceil(MAX_PHOTO_BYTES / 3) ||
    input.base64.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(input.base64)
  )
    throw new ToolError('INVALID_IMAGE')
  const bytes = Buffer.from(input.base64, 'base64')
  if (
    !bytes.length ||
    bytes.length > MAX_PHOTO_BYTES ||
    bytes.toString('base64') !== input.base64
  )
    throw new ToolError('INVALID_IMAGE')
  try {
    const info = imageSize(bytes)
    const mime: Record<string, string> = {
      jpg: 'image/jpeg',
      png: 'image/png',
      webp: 'image/webp',
    }
    const extension = input.filename
      .split('.')
      .pop()
      ?.toLowerCase()
      .replace('jpeg', 'jpg')
    if (
      mime[info.type || ''] !== input.mimeType ||
      extension !== info.type ||
      !info.width ||
      !info.height ||
      info.width > 12000 ||
      info.height > 12000 ||
      info.width * info.height > 40000000
    )
      throw Error('invalid')
  } catch {
    throw new ToolError('INVALID_IMAGE')
  }
  const upload = new Upload()
  upload.resolve({
    filename: input.filename,
    mimetype: input.mimeType,
    encoding: '7bit',
    createReadStream: () => Readable.from(bytes),
  })
  return upload
}
export async function executeEditorialWrite(
  tool: string,
  args: unknown,
  identity: Identity,
  runner: DraftRunner
) {
  if (
    !identity.scopes.includes('cms:write') ||
    !editorialAllowed(tool, identity.user.role)
  )
    throw new ToolError('FORBIDDEN')
  const input = editorialSchemas[tool].parse(args)
  const kind = (
    tool === 'upload_photo' ? 'photo' : tool.slice(tool.indexOf('_') + 1)
  ) as Kind
  const resource = resources[kind]
  const creating = !tool.startsWith('update_')
  return runner(identity, async (context) => {
    const key = `write:${hash(
      JSON.stringify([
        identity.user.id,
        identity.clientId,
        tool,
        input.idempotencyKey,
      ])
    )}`
    const digest = hash(JSON.stringify(input))
    await context.prisma.$queryRawUnsafe(
      'SELECT 1 FROM pg_advisory_xact_lock(hashtext($1))',
      key
    )
    const store = new PostgresStore(context.prisma)
    const previous = await store.get<{
      digest: string
      result: { id: string; version: string }
    }>(key)
    if (previous) {
      if (previous.payload.digest !== digest)
        throw new ToolError('IDEMPOTENCY_CONFLICT')
      await readItem(context, kind, previous.payload.result.id)
      return { ...previous.payload.result, replayed: true }
    }
    if (!creating) {
      await readItem(context, kind, input.id)
      // Identifiers come exclusively from the fixed resources map above.
      await context.prisma.$queryRawUnsafe(
        `SELECT id FROM "${resource.list}" WHERE id=$1 FOR UPDATE`,
        Number(input.id)
      )
      if (
        itemVersion(await readItem(context, kind, input.id)) !==
        input.expectedVersion
      )
        throw new ToolError('VERSION_CONFLICT')
    }
    const changes = creating ? input : input.changes
    const data: Record<string, unknown> = {}
    for (const field of Object.keys(
      fieldSets[kind as keyof typeof fieldSets]
    )) {
      if (field in changes && !(field in relationFields))
        data[field] = changes[field]
    }
    Object.assign(data, await relationshipData(context, changes, creating))
    if (tool === 'upload_photo') data.imageFile = { upload: photoUpload(input) }
    const saved = creating
      ? await context.db[resource.list].createOne({ data })
      : await context.db[resource.list].updateOne({
          where: { id: input.id },
          data,
        })
    const item = await readItem(context, kind, String(saved.id))
    const result = { ...item, version: itemVersion(item) }
    await store.put(
      key,
      'write_result',
      { digest, result },
      new Date(Date.now() + 30 * 86400000)
    )
    return { ...result, replayed: false }
  })
}
