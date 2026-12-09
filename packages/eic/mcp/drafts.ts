import { AsyncLocalStorage } from 'async_hooks'
import { getContext } from '@keystone-6/core/context'
import type { KeystoneContext } from '@keystone-6/core/types'
import { Prisma } from '@prisma/client'
import { z } from 'zod'
import { hash } from './crypto'
import { ToolError } from './errors'
import type { Identity } from './provider'
import { PostgresStore } from './store'
import {
  itemId,
  itemIds,
  idempotencyKey,
  relationshipData,
  relationFields,
} from './editorial'
import { contentBlocks, richContent } from './content'
import { savePostSchedule } from './schedule-store'

export const draftFields = {
  title: z.string().trim().min(1).max(1000),
  subtitle: z.string().max(1000),
  briefText: z.string().max(4000),
  briefBlocks: contentBlocks,
  contentText: z.string().max(50000),
  contentBlocks,
  citationsText: z.string().max(8000),
  citationsBlocks: contentBlocks,
  otherByline: z.string().max(1000),
  style: z.enum(['default', 'editor']),
  heroImageId: itemId.nullable(),
  ogImageId: itemId.nullable(),
  sectionId: itemId.nullable(),
  classifyId: itemId.nullable(),
  topicId: itemId.nullable(),
  tagIds: itemIds,
  categoryIds: itemIds,
  locationIds: itemIds,
  reporterIds: itemIds,
  stringerIds: itemIds,
  translatorIds: itemIds,
  reviewerIds: itemIds,
  writerIds: itemIds,
  sourceIds: itemIds,
  relatedPostIds: itemIds,
}
const exclusiveContent = (input: Record<string, unknown>) =>
  ['content', 'brief', 'citations'].every(
    (field) =>
      input[`${field}Text`] === undefined ||
      input[`${field}Blocks`] === undefined
  )

export const previewDraftSchema = z
  .object(draftFields)
  .partial()
  .extend({ title: draftFields.title })
  .strict()
  .refine(exclusiveContent)

export const draftSchemas = {
  create_post_draft: z
    .object(draftFields)
    .partial()
    .extend({ title: draftFields.title, idempotencyKey })
    .strict()
    .refine(exclusiveContent),
  update_post_draft: z
    .object({
      postId: itemId,
      expectedVersion: z.string().regex(/^[a-f0-9]{64}$/),
      changes: z
        .object(draftFields)
        .partial()
        .strict()
        .refine(
          (value) => Object.keys(value).length > 0 && exclusiveContent(value)
        ),
      idempotencyKey,
    })
    .strict(),
}
const transitionInput = {
  postId: itemId,
  expectedVersion: z.string().regex(/^[a-f0-9]{64}$/),
  idempotencyKey,
}
export const publishingSchemas = {
  update_post: draftSchemas.update_post_draft,
  publish_post: z.object(transitionInput).strict(),
  schedule_post: z
    .object({
      ...transitionInput,
      publishTime: z.string().datetime({ offset: true }),
    })
    .strict(),
}
export const postSchemas = { ...draftSchemas, ...publishingSchemas }
export function publishingTool(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(publishingSchemas, name)
}
export const publishingRole = (role: string) =>
  ['admin', 'moderator', 'editor'].includes(role)

export const POST_VERSION_FIELDS =
  'id title subtitle state publishTime updatedAt brief content citations otherByline style'
export const POST_RELATION_VERSION_FIELDS = Object.values(relationFields)
  .filter(({ field }) => !['image', 'category'].includes(field))
  .map(
    ({ field, many }) =>
      `${field}${many ? '(take: 100, orderBy: { id: asc })' : ''} { id }`
  )
  .join(' ')
export function postVersion(post: Record<string, unknown>): string {
  return hash(
    JSON.stringify({
      fields: [
        'id',
        'title',
        'subtitle',
        'state',
        'publishTime',
        'updatedAt',
        'brief',
        'content',
        'citations',
        'otherByline',
        'style',
      ].map((key) => post[key] ?? null),
      relations: Object.values(relationFields)
        .filter(({ field }) => !['image', 'category'].includes(field))
        .map(({ field, many }) => {
          const value = post[field]
          return many
            ? Array.isArray(value)
              ? value.map((item) => String(item.id)).sort()
              : []
            : (value as { id?: string } | null)?.id ?? null
        }),
    })
  )
}
export function draftText(text: string) {
  return {
    blocks: text.split('\n').map((line, index) => ({
      key: index.toString(36),
      text: line,
      type: 'unstyled',
      depth: 0,
      inlineStyleRanges: [],
      entityRanges: [],
      data: {},
    })),
    entityMap: {},
  }
}
type DraftInput = z.infer<(typeof postSchemas)[keyof typeof postSchemas]>
export type DraftRunner = <T>(
  identity: Identity,
  action: (context: KeystoneContext) => Promise<T>
) => Promise<T>

// Keystone 5.2 registers Prisma-specific metadata when getContext is created.
// Assigning context.prisma = tx directly breaks that metadata. Register a stable
// facade through the public API; AsyncLocalStorage routes every resolver/hook to
// its own transaction without changing shared sessions or Prisma clients.
export function createDraftRunner(
  config: Parameters<typeof getContext>[0],
  prisma: KeystoneContext['prisma']
): DraftRunner {
  const transactions = new AsyncLocalStorage<KeystoneContext['prisma']>()
  const facade = new Proxy(prisma, {
    get(_target, key) {
      const client = transactions.getStore()
      if (!client)
        throw new Error('Draft context requires an active transaction')
      const value = client[key]
      return typeof value === 'function' ? value.bind(client) : value
    },
  })
  let base: KeystoneContext | undefined
  return async (identity, action) => {
    if (!base) {
      const module = {
        Prisma,
        PrismaClient: class {
          constructor() {
            return facade
          }
        },
      }
      base = getContext(
        config,
        module as unknown as Parameters<typeof getContext>[1]
      )
    }
    const context = base.withSession({
      listKey: 'User',
      itemId: identity.user.id,
      data: identity.user,
    })
    return prisma.$transaction(
      (tx: KeystoneContext['prisma']) =>
        transactions.run(tx, () => action(context)),
      { timeout: 45000, maxWait: 5000 }
    )
  }
}
export async function readablePost(
  context: KeystoneContext,
  identity: Identity,
  id: string
) {
  const owner = ['admin', 'moderator'].includes(identity.user.role)
    ? {}
    : { createdBy: { id: { equals: identity.user.id } } }
  const rows = await context.query.Post.findMany({
    where: { AND: [{ id: { equals: id } }, owner] },
    take: 1,
    query:
      POST_VERSION_FIELDS +
      (identity.user.role === 'contributor'
        ? ''
        : ' ' + POST_RELATION_VERSION_FIELDS),
  })
  if (!rows.length) throw new ToolError('NOT_FOUND')
  return rows[0]
}
export async function executeDraft(
  name: keyof typeof postSchemas,
  input: DraftInput,
  identity: Identity,
  runner: DraftRunner
) {
  if (
    !identity.scopes.includes('cms:write') ||
    !['admin', 'moderator', 'editor', 'contributor'].includes(
      identity.user.role
    )
  )
    throw new ToolError('FORBIDDEN')
  if (
    publishingTool(name) &&
    (!identity.scopes.includes('cms:publish') ||
      !publishingRole(identity.user.role))
  )
    throw new ToolError('FORBIDDEN')
  const changes =
    'changes' in input ? input.changes : 'title' in input ? input : {}
  if (
    identity.user.role === 'contributor' &&
    (Object.keys(changes).some((key) => key in relationFields) ||
      [
        changes.contentBlocks,
        changes.briefBlocks,
        changes.citationsBlocks,
      ].some((blocks) => blocks?.some((block) => block.type === 'image')))
  )
    throw new ToolError('FORBIDDEN')
  return runner(identity, async (context) => {
    const key = `write:${hash(
      JSON.stringify([
        identity.user.id,
        identity.clientId,
        name,
        input.idempotencyKey,
      ])
    )}`
    const digest = hash(JSON.stringify(input))
    // Lock even an absent idempotency row; same key across instances is serialized.
    await context.prisma.$queryRawUnsafe(
      'SELECT 1 FROM pg_advisory_xact_lock(hashtext($1))',
      key
    )
    const store = new PostgresStore(context.prisma)
    const previous = await store.get<{
      digest: string
      result: { id: string; version: string; state: string }
    }>(key)
    if (previous) {
      if (previous.payload.digest !== digest)
        throw new ToolError('IDEMPOTENCY_CONFLICT')
      await readablePost(context, identity, previous.payload.result.id)
      return { ...previous.payload.result, replayed: true }
    }
    const data: Record<string, unknown> = await relationshipData(
      context,
      changes,
      name === 'create_post_draft'
    )
    if (changes.otherByline !== undefined)
      data.otherByline = changes.otherByline
    if (changes.style !== undefined) data.style = changes.style
    if (changes.citationsText !== undefined)
      data.citations = draftText(changes.citationsText)
    if (changes.contentBlocks !== undefined)
      data.content = await richContent(context, changes.contentBlocks)
    if (changes.briefBlocks !== undefined)
      data.brief = await richContent(context, changes.briefBlocks)
    if (changes.citationsBlocks !== undefined)
      data.citations = await richContent(context, changes.citationsBlocks)
    if (changes.title !== undefined) data.title = changes.title
    if (changes.subtitle !== undefined) data.subtitle = changes.subtitle
    if (changes.briefText !== undefined)
      data.brief = draftText(changes.briefText)
    if (changes.contentText !== undefined)
      data.content = draftText(changes.contentText)
    let id: string
    if ('postId' in input) {
      // Visibility is checked both before and after locking; never leak a hidden ID.
      await readablePost(context, identity, input.postId)
      await context.prisma.$queryRawUnsafe(
        'SELECT id FROM "Post" WHERE id=$1 FOR UPDATE',
        Number(input.postId)
      )
      const current = await readablePost(context, identity, input.postId)
      if (name === 'update_post_draft' && current.state !== 'draft')
        throw new ToolError('NOT_A_DRAFT')
      const allowed =
        name === 'update_post'
          ? ['draft', 'published', 'scheduled']
          : ['draft', 'scheduled']
      if (publishingTool(name) && !allowed.includes(current.state))
        throw new ToolError('INVALID_POST_STATE')
      if (postVersion(current) !== input.expectedVersion)
        throw new ToolError('VERSION_CONFLICT')
      if (name === 'publish_post') {
        data.state = 'published'
        data.publishTime = new Date().toISOString()
      }
      if (name === 'schedule_post' && 'publishTime' in input) {
        const time = Date.parse(input.publishTime)
        if (!Number.isFinite(time) || time <= Date.now())
          throw new ToolError('PUBLISH_TIME_MUST_BE_FUTURE')
        data.state = 'scheduled'
        data.publishTime = new Date(time).toISOString()
      }
      // Keystone's update API enforces list/field ACL, editing locks, converters,
      // validation, tracking and normal afterOperation hooks on this transaction.
      await context.db.Post.updateOne({ where: { id: input.postId }, data })
      id = input.postId
    } else {
      const created = await context.db.Post.createOne({
        data: {
          ...data,
          state: 'draft',
          publishTime: new Date().toISOString(),
        },
      })
      id = String(created.id)
    }
    const post = await readablePost(context, identity, id)
    if (name === 'schedule_post')
      await savePostSchedule(context, post, identity)
    const result = {
      id,
      state: post.state,
      publishTime: post.publishTime,
      version: postVersion(post),
    }
    await store.put(
      key,
      'write_result',
      { digest, result },
      new Date(Date.now() + 30 * 86400000)
    )
    return { ...result, replayed: false }
  })
}
