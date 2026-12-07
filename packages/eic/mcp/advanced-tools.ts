import { z } from 'zod'
import type { KeystoneContext } from '@keystone-6/core/types'
import envVar from '../environment-variables'
import type { PostIdeaAccess } from '../services/post-idea-suggestion'
import type { Identity } from './provider'
import { ToolError } from './errors'

export const aiSchemas = {
  check_tag_similarity: z
    .object({ name: z.string().trim().min(1).max(500) })
    .strict(),
  find_similar_rss_articles: z
    .object({ postId: z.string().regex(/^[1-9][0-9]{0,9}$/) })
    .strict(),
  suggest_post_idea: z
    .object({
      input: z.string().trim().min(3).max(4000),
      selectedKeywords: z
        .array(z.string().trim().min(1).max(100))
        .min(1)
        .max(10)
        .optional(),
      searchMode: z.enum(['expanded', 'selected-only']).default('expanded'),
    })
    .strict(),
}
export type AiTool = keyof typeof aiSchemas
export function aiAvailable(name: string): boolean {
  if (name === 'check_tag_similarity')
    return (
      envVar.featureToggle.tagVector &&
      envVar.tagEmbedding.similarityCheck.enabled
    )
  if (name === 'find_similar_rss_articles')
    return envVar.featureToggle.postVector
  if (name === 'suggest_post_idea')
    return (
      envVar.featureToggle.postIdeaSuggestions &&
      envVar.featureToggle.postVector
    )
  return false
}
export function aiRoleAllowed(name: string, role: string) {
  return (
    ['admin', 'moderator', 'editor'].includes(role) ||
    (name === 'suggest_post_idea' && role === 'contributor')
  )
}
function ownerFilter(identity: Identity) {
  return ['admin', 'moderator'].includes(identity.user.role)
    ? {}
    : { createdBy: { id: { equals: identity.user.id } } }
}
// Convert only the known existing service's Prisma to-one filter shape to the
// GraphQL relationship shape. No caller-supplied filters reach this adapter.
function queryFilter(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(queryFilter)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      key === 'section' ? { is: queryFilter(item) } : queryFilter(item),
    ])
  )
}
export function ideaAccess(
  context: KeystoneContext,
  identity: Identity
): PostIdeaAccess {
  return {
    ownerId: ['admin', 'moderator'].includes(identity.user.role)
      ? null
      : Number(identity.user.id),
    readPosts: async (args) => {
      const relationships =
        identity.user.role === 'contributor'
          ? ''
          : 'section { name slug } categories { name slug } tags { name }'
      const rows = await context.query.Post.findMany({
        where: {
          AND: [
            queryFilter(args.where) as NonNullable<
              Parameters<KeystoneContext['query']['Post']['findMany']>[0]
            >['where'],
            ownerFilter(identity),
          ],
        },
        take: Math.min(args.take || 200, 200),
        orderBy: [{ publishTime: 'desc' }],
        query: `id title subtitle state publishTime contentPreview ${relationships}`,
      })
      return rows.map((row) => ({
        ...row,
        id: Number(row.id),
        publishTime: new Date(row.publishTime),
        section: row.section || null,
        categories: row.categories || [],
        tags: row.tags || [],
      })) as Awaited<ReturnType<PostIdeaAccess['readPosts']>>
    },
  }
}
function safeLink(value: unknown): string | null {
  try {
    const url = new URL(String(value))
    return ['https:', 'http:'].includes(url.protocol) ? url.href : null
  } catch {
    return null
  }
}
export async function executeAi(
  name: AiTool,
  input: Record<string, unknown>,
  context: KeystoneContext,
  identity: Identity
) {
  if (
    !identity.scopes.includes('cms:ai') ||
    !aiRoleAllowed(name, identity.user.role)
  )
    throw new ToolError('FORBIDDEN')
  if (!aiAvailable(name)) throw new ToolError('FEATURE_DISABLED')
  if (name === 'check_tag_similarity') {
    const { checkTagNameSimilarity } = await import(
      '../services/tag-similarity-check'
    )
    const result = await checkTagNameSimilarity(context, input.name as string)
    const candidates = result.similarTags.slice(0, 50)
    const rows = await context.query.Tag.findMany({
      where: { id: { in: candidates.map((row) => String(row.id)) } },
      take: 50,
      query: 'id name',
    })
    const visible = new Map(rows.map((row) => [String(row.id), row]))
    return {
      enabled: result.enabled,
      distanceThreshold: result.distanceThreshold,
      items: candidates.flatMap((row) => {
        const tag = visible.get(String(row.id))
        return tag
          ? [
              {
                id: tag.id,
                name: String(tag.name).slice(0, 1000),
                distance: row.distance,
              },
            ]
          : []
      }),
    }
  }
  if (name === 'find_similar_rss_articles') {
    const rows = await context.query.Post.findMany({
      where: { AND: [{ id: { equals: input.postId } }, ownerFilter(identity)] },
      take: 1,
      query: 'id title',
    })
    if (!rows.length) throw new ToolError('NOT_FOUND')
    const { findSimilarRssArticlesByPostTitle } = await import(
      '../services/post-title-similarity'
    )
    const candidates = await findSimilarRssArticlesByPostTitle(
      context,
      input.postId as string
    )
    const ids = candidates
      .filter(Boolean)
      .slice(0, 50)
      .flatMap((row) => (row ? [String(row.id)] : []))
    const articles = await context.query.RssArticle.findMany({
      where: { id: { in: ids } },
      take: 50,
      query: 'id title source link publishedAt summary',
    })
    const visible = new Map(articles.map((row) => [String(row.id), row]))
    return {
      enabled: true,
      items: ids.flatMap((id) => {
        const row = visible.get(id)
        return row
          ? [
              {
                id: row.id,
                title: String(row.title).slice(0, 1000),
                source: String(row.source).slice(0, 500),
                link: safeLink(row.link),
                publishedAt: row.publishedAt,
                summary: String(row.summary || '').slice(0, 500),
              },
            ]
          : []
      }),
    }
  }
  const { suggestPostIdea } = await import('../services/post-idea-suggestion')
  const result = await suggestPostIdea(
    context,
    input.input as string,
    input.selectedKeywords as string[] | undefined,
    undefined,
    input.searchMode as string,
    ideaAccess(context, identity)
  )
  // Never expose internal debug queries, candidate counts or raw service errors.
  return {
    structured: result.structured,
    keywordOptions: result.keywordOptions,
    needsKeywordSelection: result.needsKeywordSelection,
    weakMatch: result.weakMatch,
    analysis: result.analysis,
    searchMode: result.searchMode,
    items: result.results.slice(0, 20).map((row) => ({
      id: row.post.id,
      title: row.post.title,
      state: row.post.state,
      publishTime: row.post.publishTime,
      summary: row.sourcePreview.slice(0, 500),
      similarity: row.similarity,
      relevanceTier: row.relevanceTier,
    })),
  }
}
