import { agentRequest, askAgent } from './agent'
import { compose, composeRequest, createRequest } from './compose'
import express from 'express'
import { driveQuery, readDrive } from '../services/drive-reader'
import { z } from 'zod'
import type { KeystoneContext } from '@keystone-6/core/types'
import { editorDraft } from './assistant-model'
import { supportedScopes } from './config'
import { hash, randomToken } from './crypto'
import { postVersion, publishingRole, readablePost } from './drafts'
import { itemId } from './editorial'
import { ToolError } from './errors'
import { active, Identity, McpUser, validUser } from './provider'
import { executeTool, toolVisible, ToolRuntime } from './tools'

const base = z.object({ postId: itemId }).strict()
const request = z.discriminatedUnion('action', [
  agentRequest,
  composeRequest,
  createRequest,
  base.extend({ action: z.literal('status') }),
  base.extend({ action: z.literal('drive'), query: driveQuery }),
  base.extend({
    action: z.literal('suggest'),
    kind: z.enum(['tags', 'related', 'summary', 'command']),
    instruction: z.string().trim().max(1500).default(''),
    draft: editorDraft,
  }),
  base.extend({
    action: z.literal('prepare'),
    operation: z.enum(['publish_post', 'schedule_post']),
    updatedAt: z.string().datetime().nullable(),
    publishTime: z.string().datetime().optional(),
  }),
  base.extend({
    action: z.literal('confirm'),
    ticket: z.string().regex(/^[\w-]{43}$/),
  }),
])
type Confirmation = {
  userId: string
  operation: 'publish_post' | 'schedule_post'
  args: {
    postId: string
    expectedVersion: string
    publishTime?: string
    idempotencyKey: string
  }
}
export const assistantPath = '/api/editor-assistant'
export function registerAssistant(
  router: express.Router,
  common: KeystoneContext,
  runtime: ToolRuntime,
  loadUser: (id: string) => Promise<McpUser | null>
) {
  const { config, store } = runtime
  router.post(
    assistantPath,
    express.json({ limit: '512kb' }),
    async (req, res) => {
      try {
        if (
          req.headers.origin !== config.issuer ||
          req.headers.authorization ||
          !req.is('application/json')
        )
          throw new ToolError('FORBIDDEN')
        const session = (await common.withRequest(req, res)).session
        if (session?.authProvider !== 'google' || session.listKey !== 'User')
          throw new ToolError('GOOGLE_REQUIRED')
        const parsed = request.safeParse(req.body)
        if (!parsed.success) throw new ToolError('INVALID_ARGUMENTS')
        const input = parsed.data
        const { postId } = input
        const authorize = async () => {
          const user = await loadUser(String(session.itemId))
          if (
            !validUser(user) ||
            user.email !== session.data?.email?.trim().toLowerCase() ||
            !publishingRole(user.role)
          )
            throw new ToolError('FORBIDDEN')
          const identity: Identity = {
            user,
            clientId: 'cms-assistant',
            grantKey: 'cms-assistant:' + user.id,
            scopes: supportedScopes(config).filter(
              (s) => s !== 'offline_access'
            ),
          }
          const context = common.withSession({
            listKey: 'User',
            itemId: user.id,
            data: user,
          })
          const post = postId
            ? await readablePost(context, identity, postId)
            : undefined
          const available = (name: string) =>
            toolVisible(name, identity, runtime)
          const run = async (name: string, args: unknown) => {
            if (!available(name)) throw new ToolError('FEATURE_DISABLED')
            return executeTool(name, args, context, identity, config.secret, {
              ...runtime,
              editorDraft:
                input.action === 'suggest' ||
                (input.action === 'agent' &&
                  postId &&
                  (args as { postId?: string })?.postId === postId)
                  ? input.draft
                  : undefined,
            })
          }
          return { post, user, available, run, identity }
        }
        if (
          !(await store.rate(
            'assistant:' + hash(String(session.itemId)),
            90,
            60
          ))
        )
          throw new ToolError('RATE_LIMITED')
        const { post, user, available, run } = await authorize()
        if (input.action === 'agent') {
          if (Boolean(input.postId) !== Boolean(input.draft))
            throw new ToolError('INVALID_ARGUMENTS')
          if (!available('assist_post')) throw new ToolError('FEATURE_DISABLED')
          if (!(await store.rate('rate:tool:ai:' + hash(user.id), 10, 900)))
            throw new ToolError('RATE_LIMITED')
          const fresh = async () => {
            const current = await authorize()
            if (
              current.user.role !== user.role ||
              !current.available('assist_post')
            )
              throw new ToolError('FORBIDDEN')
            return current
          }
          const stream = req.get('accept') === 'application/x-ndjson'
          if (stream) {
            res.set({
              'Content-Type': 'application/x-ndjson; charset=utf-8',
              'Cache-Control': 'no-store, no-transform',
              'X-Accel-Buffering': 'no',
            })
            res.flushHeaders()
          }
          const result = await askAgent(
            input,
            { role: user.role, available, run },
            fresh,
            stream
              ? (step) => {
                  if (!res.destroyed) res.write(JSON.stringify({ step }) + '\n')
                }
              : undefined
          )
          if (stream) res.end(JSON.stringify({ result }) + '\n')
          else res.json(result)
          return
        }
        if (input.action === 'compose' || input.action === 'create') {
          const { driveToken, startDrive } = await import(
            '../services/drive-auth'
          )
          const result = await compose(input, config.secret, user.id, {
            token: () => driveToken(req, res, user, store),
            connect: () => startDrive(req, res, user),
            available,
            run,
            save: async (article, idempotencyKey, imported, upload) => {
              const { identity } = await authorize()
              if (!runtime.draftRunner) throw new ToolError('FEATURE_DISABLED')
              return runtime.draftRunner(identity, async (tx) => {
                // Both CMS writes and their idempotency records share the same transaction.
                const write = (name: string, args: unknown) =>
                  executeTool(name, args, tx, identity, config.secret, {
                    ...runtime,
                    draftRunner: async (_, fn) => fn(tx),
                  })
                const uploaded = new Map<string, string>()
                async function saveImage(
                  image: (typeof imported.uploads)[number]
                ) {
                  const digest = hash(image.base64)
                  const saved = uploaded.get(digest)
                  if (saved) return saved
                  const result = await write('upload_photo', {
                    ...image,
                    idempotencyKey: hash(idempotencyKey + ':' + digest),
                  })
                  const id = itemId.parse(result.id)
                  uploaded.set(digest, id)
                  return id
                }
                const ids: string[] = []
                for (const image of imported.uploads)
                  ids.push(await saveImage(image))
                const heroImageId = upload ? await saveImage(upload) : undefined
                const contentBlocks = imported.blocks.map((block) => {
                  if (block.type !== 'image') return block
                  const photoId = ids[Number(block.photoId) - 1]
                  if (!photoId) throw new ToolError('INVALID_IMAGE')
                  return { ...block, photoId }
                })
                const draft = await write('create_post_draft', {
                  title: article.title,
                  briefText: article.briefText,
                  contentBlocks,
                  idempotencyKey,
                  ...(heroImageId ? { heroImageId } : {}),
                })
                return {
                  id: draft.id,
                  state: draft.state,
                  photoId: heroImageId,
                }
              })
            },
          })
          res.json(result)
          return
        }
        if (!post || !postId) throw new ToolError('FORBIDDEN')
        if (input.action === 'drive') {
          const { driveToken, startDrive } = await import(
            '../services/drive-auth'
          )
          if (input.query.op === 'connect') {
            res.json(await startDrive(req, res, user))
            return
          }
          const token = await driveToken(
            req,
            res,
            user,
            store,
            input.query.op === 'disconnect'
          )
          if (input.query.op === 'disconnect') {
            res.json({ disconnected: true })
            return
          }
          if (!token) throw new ToolError('DRIVE_CONNECT')
          res.json(await readDrive(token, input.query))
          return
        }
        if (input.action === 'status') {
          res.json({
            tags: available('suggest_post_tags'),
            related: available('find_related_posts'),
            ai: available('assist_post'),
            publish:
              available('publish_post') &&
              ['draft', 'scheduled'].includes(post.state),
            state: post.state,
          })
          return
        }
        if (input.action === 'prepare') {
          const schedule = input.operation === 'schedule_post'
          if (!available(input.operation)) throw new ToolError('FORBIDDEN')
          if (!['draft', 'scheduled'].includes(post.state))
            throw new ToolError('INVALID_POST_STATE')
          if (input.updatedAt !== (post.updatedAt ?? null))
            throw new ToolError('VERSION_CONFLICT')
          if (
            schedule !== !!input.publishTime ||
            (input.publishTime && Date.parse(input.publishTime) <= Date.now())
          )
            throw new ToolError('PUBLISH_TIME_MUST_BE_FUTURE')
          const ticket = randomToken()
          const confirmation: Confirmation = {
            userId: user.id,
            operation: input.operation,
            args: {
              postId,
              expectedVersion: postVersion(post),
              idempotencyKey: randomToken(),
              ...(schedule ? { publishTime: input.publishTime } : {}),
            },
          }
          await store.put(
            'assistant-confirm:' + hash(ticket),
            'assistant-confirm',
            confirmation,
            new Date(Date.now() + 120000)
          )
          res.json({
            ticket,
            title: post.title,
            postId,
            operation: input.operation,
            publishTime: input.publishTime,
            state: post.state,
          })
          return
        }
        if (input.action === 'confirm') {
          const key = 'assistant-confirm:' + hash(input.ticket)
          const record = await store.get<Confirmation>(key)
          if (
            !active(record) ||
            record.payload.userId !== user.id ||
            record.payload.args.postId !== postId ||
            !(await store.consume(key))
          )
            throw new ToolError('INVALID_CONFIRMATION')
          const { operation, args } = record.payload
          if (postVersion(post) !== args.expectedVersion)
            throw new ToolError('VERSION_CONFLICT')
          const result = await run(operation, args)
          console.info('[CMS assistant]', {
            operation,
            postId,
            userId: user.id,
            state: result.state,
          })
          res.json({ state: result.state, publishTime: result.publishTime })
          return
        }
        let read = run
        let kind: string = input.kind
        if (kind === 'command' || kind === 'summary') {
          if (kind === 'command' && !input.instruction)
            throw new ToolError('INVALID_ARGUMENTS')
          const answer = await run('assist_post', {
            postId,
            mode: kind,
            instruction: input.instruction,
          })
          // A model can request only these two read operations, never an arbitrary tool.
          if (answer.kind !== 'tags' && answer.kind !== 'related') {
            res.json(answer)
            return
          }
          kind = answer.kind
          read = (await authorize()).run
        }
        if (kind === 'tags') {
          const result = await read('suggest_post_tags', { postId })
          const candidates = result.candidates as Array<{
            existingTag?: { id: string; name: string }
            suggestedName: string
          }>
          res.json({
            kind,
            items: candidates.flatMap((c) =>
              c.existingTag
                ? [{ id: c.existingTag.id, label: c.existingTag.name }]
                : []
            ),
            newTags: candidates
              .filter((c) => !c.existingTag)
              .map((c) => c.suggestedName),
          })
          return
        }
        const result = await read('find_related_posts', { postId, limit: 5 })
        res.json({
          kind: 'related',
          items: (result.items as Array<{ id: string; title: string }>).map(
            (p) => ({ id: p.id, label: p.title })
          ),
        })
      } catch (error) {
        const code = error instanceof ToolError ? error.code : 'ASSISTANT_ERROR'
        if (res.headersSent) {
          if (!res.destroyed) res.end(JSON.stringify({ error: code }) + '\n')
          return
        }
        res
          .status(
            code === 'GOOGLE_REQUIRED'
              ? 401
              : code === 'FORBIDDEN'
              ? 403
              : code === 'RATE_LIMITED'
              ? 429
              : code === 'VERSION_CONFLICT'
              ? 409
              : 400
          )
          .json({ error: code })
      }
    }
  )
}
