import {
  composeInput,
  composeArticle,
  assistantModel,
  EditorDraft,
} from './assistant-model'
import { z } from 'zod'
import type { KeystoneContext } from '@keystone-6/core/types'
import envVar from '../environment-variables'
import type { PostIdeaAccess } from '../services/post-idea-suggestion'
import type { Identity } from './provider'
import { ToolError } from './errors'
import { readablePost } from './drafts'
import type { PostTagAccess } from '../services/ai-post-tags-suggestion'

export const aiSchemas = {
  compose_article: composeInput,
  assist_post: z
    .object({
      postId: z.string().regex(/^[1-9][0-9]{0,9}$/),
      mode: z.enum(['summary', 'command']),
      instruction: z.string().trim().max(1500).default(''),
    })
    .strict(),
  suggest_post_tags: z
    .object({ postId: z.string().regex(/^[1-9][0-9]{0,9}$/) })
    .strict(),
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
  if (name === 'compose_article' || name === 'assist_post')
    return !!envVar.ai?.gemini?.apiKey
  if (name === 'suggest_post_tags')
    return envVar.featureToggle.postVector && envVar.featureToggle.tagVector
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

export function postTagAccess(
  context: KeystoneContext,
  identity: Identity,
  postId: string,
  draft?: EditorDraft
): PostTagAccess {
  return {
    readPost: async () => {
      const post = await readablePost(context, identity, postId)
      return {
        content: draft ? { blocks: [{ text: draft.content }] } : post.content,
        tags: draft
          ? draft.tagIds.map((id) => ({ id: Number(id) }))
          : (post.tags || []).map((tag: { id: string }) => ({
              id: Number(tag.id),
            })),
      }
    },
    filterTags: async (tags) => {
      const visible = new Map<
        number,
        { id: number; name: string; isFeatured: boolean }
      >()
      for (let start = 0; start < tags.length; start += 100) {
        const rows = await context.query.Tag.findMany({
          where: {
            id: {
              in: tags.slice(start, start + 100).map((tag) => String(tag.id)),
            },
          },
          take: 100,
          query: 'id name isFeatured',
        })
        for (const row of rows)
          visible.set(Number(row.id), {
            id: Number(row.id),
            name: String(row.name),
            isFeatured: row.isFeatured === true,
          })
      }
      return tags.flatMap((tag) => {
        const row = visible.get(tag.id)
        return row ? [row] : []
      })
    },
  }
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
  identity: Identity,
  draft?: EditorDraft
) {
  if (
    !identity.scopes.includes('cms:ai') ||
    !aiRoleAllowed(name, identity.user.role)
  )
    throw new ToolError('FORBIDDEN')
  if (!aiAvailable(name)) throw new ToolError('FEATURE_DISABLED')
  if (name === 'compose_article')
    return composeArticle(composeInput.parse(input))
  if (name === 'assist_post') {
    const args = aiSchemas.assist_post.parse(input)
    const post = await readablePost(context, identity, args.postId)
    const text = (value: unknown) =>
      typeof value === 'string'
        ? value
        : ((value as { blocks?: { text: string }[] })?.blocks || [])
            .map((b) => b.text)
            .join('\n')
    const article = draft || {
      title: post.title,
      brief: text(post.brief),
      content: text(post.content),
    }
    return assistantModel(args, {
      title: article.title,
      brief: article.brief,
      content: article.content,
    })
  }
  if (name === 'suggest_post_tags') {
    const access = postTagAccess(
      context,
      identity,
      input.postId as string,
      draft
    )
    await access.readPost()
    const { suggestAndApplyPostTags } = await import(
      '../services/ai-post-tags-suggestion'
    )
    const result = await suggestAndApplyPostTags(
      context,
      input.postId as string,
      access
    )
    const visible = new Map(
      (
        await access.filterTags(
          result.candidates.flatMap((candidate) =>
            candidate.existingTag
              ? [
                  {
                    ...candidate.existingTag,
                    id: Number(candidate.existingTag.id),
                  },
                ]
              : []
          )
        )
      ).map((tag) => [String(tag.id), tag])
    )
    return {
      applied: false,
      targetCount: result.targetCount,
      candidates: result.candidates.slice(0, 10).flatMap((candidate) => {
        if (!candidate.existingTag)
          return candidate.kind === 'new'
            ? [
                {
                  kind: 'new',
                  suggestedName: candidate.suggestedName.slice(0, 500),
                },
              ]
            : []
        const tag = visible.get(candidate.existingTag.id)
        return tag
          ? [
              {
                kind: tag.isFeatured ? 'featured-existing' : 'existing',
                suggestedName: tag.name,
                existingTag: { ...tag, id: String(tag.id) },
              },
            ]
          : []
      }),
      possibleTypos: result.possibleTypos.slice(0, 30).map((item) => ({
        original: item.original.slice(0, 500),
        suggested: item.suggested.slice(0, 500),
      })),
    }
  }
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
