import type { KeystoneContext } from '@keystone-6/core/types'
import type { Identity } from './provider'
import { PostgresStore } from './store'

export type PostSchedule = {
  postId: string
  userId: string
  email: string
  clientId: string
  publishTime: string
  status: 'pending' | 'published' | 'cancelled' | 'blocked'
}
export const scheduleKey = (postId: string) => `post-schedule:${postId}`

// Caller holds the Post row lock. Use the same transaction as the state update.
export async function savePostSchedule(
  context: KeystoneContext,
  post: Record<string, unknown>,
  identity: Identity
) {
  const key = scheduleKey(String(post.id))
  const payload: PostSchedule = {
    postId: String(post.id),
    userId: identity.user.id,
    email: identity.user.email,
    clientId: identity.clientId,
    publishTime: String(post.publishTime),
    status: 'pending',
  }
  const store = new PostgresStore(context.prisma)
  const previous = await store.get<PostSchedule>(key, true)
  if (previous) await store.update(key, payload)
  else
    await store.put(
      key,
      'post_schedule',
      payload,
      new Date('9999-12-31T00:00:00Z')
    )
}
