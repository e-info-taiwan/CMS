import type { KeystoneContext } from '@keystone-6/core/types'
import type { Identity, McpUser } from './provider'
import { PostgresStore } from './store'
import { DraftRunner, publishingRole, readablePost } from './drafts'
import { PostSchedule, scheduleKey } from './schedule-store'
import { ToolError } from './errors'

// Only schedules explicitly created by MCP are processed. No scan/publish of
// unrelated CMS scheduled posts, no network timer or instance-local queue.
export async function processPostSchedule(postId: string, runner: DraftRunner) {
  const bootstrap: Identity = {
    user: { id: '0', name: '', email: '', role: '' },
    clientId: 'mcp-scheduler',
    grantKey: '',
    scopes: [],
  }
  return runner(bootstrap, async (context) => {
    // Same lock order as schedule_post: Post first, then its schedule record.
    await context.prisma.$queryRawUnsafe(
      'SELECT id FROM "Post" WHERE id=$1 FOR UPDATE',
      Number(postId)
    )
    const store = new PostgresStore(context.prisma)
    const key = scheduleKey(postId)
    const record = await store.get<PostSchedule>(key, true)
    if (!record || record.payload.status !== 'pending') return 'skipped'
    const schedule = record.payload
    const finish = async (
      status: Exclude<PostSchedule['status'], 'pending'>
    ) => {
      await store.update(key, { ...schedule, status })
      return status
    }
    // Internal identity lookup, never exposed as an MCP tool. Recheck current
    // role/account; use that real session for Post query, mutation and hooks.
    const user = await context.prisma.user.findUnique({
      where: { id: Number(schedule.userId) },
      select: { id: true, name: true, email: true, role: true },
    })
    if (!user || !publishingRole(user.role) || user.email !== schedule.email)
      return finish('blocked')
    const identity: Identity = {
      ...bootstrap,
      user: { ...user, id: String(user.id) } as McpUser,
      clientId: schedule.clientId,
      scopes: ['cms:read', 'cms:write', 'cms:publish'],
    }
    const scoped = context.withSession({
      listKey: 'User',
      itemId: identity.user.id,
      data: identity.user,
    })
    let post
    try {
      post = await readablePost(scoped, identity, postId)
    } catch (error) {
      if (error instanceof ToolError && error.code === 'NOT_FOUND')
        return finish('blocked')
      throw error
    }
    if (
      post.state !== 'scheduled' ||
      Date.parse(post.publishTime) !== Date.parse(schedule.publishTime)
    )
      return finish('cancelled')
    if (Date.parse(schedule.publishTime) > Date.now()) return 'not_due'
    // Preserve the chosen publication timestamp. Normal CMS validation, edit
    // locks, tracking, CDN and vector hooks execute; failure rolls back the job.
    await scoped.db.Post.updateOne({
      where: { id: postId },
      data: { state: 'published' },
    })
    return finish('published')
  })
}

export async function runScheduledPosts(
  context: KeystoneContext,
  runner: DraftRunner,
  apply = false
) {
  const rows = (await context.prisma.$queryRawUnsafe(
    `SELECT payload FROM "McpRecord" WHERE kind='post_schedule' AND payload->>'status'='pending' AND (payload->>'publishTime')::timestamptz <= NOW() ORDER BY (payload->>'publishTime')::timestamptz, key LIMIT 50`
  )) as Array<{ payload: PostSchedule }>
  const report = {
    due: rows.length,
    published: 0,
    cancelled: 0,
    blocked: 0,
    skipped: 0,
    failed: 0,
  }
  if (!apply) return report
  for (const { payload } of rows) {
    try {
      const result = await processPostSchedule(payload.postId, runner)
      if (result === 'not_due') report.skipped++
      else report[result]++
    } catch {
      report.failed++
      console.error('[MCP schedule] publish failed', { postId: payload.postId })
    }
  }
  return report
}
