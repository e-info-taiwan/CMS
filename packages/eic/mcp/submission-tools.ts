import { z } from 'zod'
import type { KeystoneContext } from '@keystone-6/core/types'
import type { Identity } from './provider'
import envVar from '../environment-variables'
import { itemId, relationshipData, relationFields } from './editorial'
import { previewDraftSchema, readablePost } from './drafts'
import { richContent } from './content'
import { editorialStyle } from './style'
import { ToolError } from './errors'

export const submissionSchemas = {
  check_photo_duplicates: z.object({ photoId: itemId }).strict(),
  match_post_tags: z
    .object({ postId: itemId, afterTagId: itemId.optional() })
    .strict(),
  find_related_posts: z
    .object({
      postId: itemId,
      limit: z.number().int().min(1).max(10).default(3),
    })
    .strict(),
  check_editorial_style: z
    .object({
      title: z.string().max(1000).default(''),
      text: z.string().max(50000),
    })
    .strict(),
  preview_post_draft: previewDraftSchema,
}
export const submissionDescriptions = {
  check_photo_duplicates:
    '查詢可讀照片的 pHash 高度相近、近似及向量相似候選，並回報索引是否就緒；不代表版權或完全相同檔案。未完成索引不能判定沒有重複。',
  match_post_tags:
    '以可讀文章文字比對既有標籤，不使用 AI、不新增或連結標籤。每次掃描最多 1000 個標籤；有 nextAfterTagId 時可繼續掃描。',
  find_related_posts:
    '依共同標籤推薦近五年已發布且有權讀取的相關文章，數量不足時以現有文章向量搜尋補齊，無標籤也可查詢，最多 10 筆。editor 僅限自己文章；最多比較最近 100 篇候選，不自動修改關聯。',
  check_editorial_style:
    '檢查繁體中文編輯用字、常見錯字、全半形與日期格式，只回報建議，不改稿或呼叫 AI。位置為 UTF-16 offset。',
  preview_post_draft:
    '上稿預檢：驗證草稿格式、關聯與照片可讀性，回報字數、圖數及編輯提醒，不寫入或發布。接受與 create_post_draft 相同的內容欄位，但不含 idempotencyKey；通過不保證後續寫入成功，寫入時仍執行 CMS hooks。',
}
export const submissionAvailable = (name: string) =>
  name !== 'check_photo_duplicates' || envVar.featureToggle.photoVector === true
export function submissionAllowed(name: string, role: string) {
  return (
    ['admin', 'moderator', 'editor'].includes(role) ||
    (role === 'contributor' &&
      ['check_editorial_style', 'preview_post_draft'].includes(name))
  )
}
const ownerFilter = (identity: Identity) =>
  ['admin', 'moderator'].includes(identity.user.role)
    ? {}
    : { createdBy: { id: { equals: identity.user.id } } }
function plain(value: unknown): string {
  if (typeof value === 'string') {
    try {
      return plain(JSON.parse(value))
    } catch {
      return value
    }
  }
  const blocks = (value as { blocks?: Array<{ text?: string }> } | null)?.blocks
  return Array.isArray(blocks) ? blocks.map((b) => b.text || '').join('\n') : ''
}
const normalize = (value: string) =>
  value.normalize('NFKC').toLowerCase().replace(/臺/g, '台')

export async function executeSubmission(
  name: keyof typeof submissionSchemas,
  args: unknown,
  context: KeystoneContext,
  identity: Identity,
  draft?: import('./assistant-model').EditorDraft
): Promise<Record<string, unknown>> {
  if (!submissionAllowed(name, identity.user.role))
    throw new ToolError('FORBIDDEN')
  if (name === 'check_editorial_style') {
    const input = submissionSchemas.check_editorial_style.parse(args)
    return editorialStyle(input.title, input.text)
  }
  if (name === 'preview_post_draft') {
    const input = previewDraftSchema.parse(args)
    const groups = [
      input.contentBlocks,
      input.briefBlocks,
      input.citationsBlocks,
    ]
    if (
      identity.user.role === 'contributor' &&
      (Object.keys(input).some((k) => k in relationFields) ||
        groups.some((blocks) => blocks?.some((b) => b.type === 'image')))
    )
      throw new ToolError('FORBIDDEN')
    await relationshipData(context, input, true)
    for (const blocks of groups) if (blocks) await richContent(context, blocks)
    const text =
      input.contentText ??
      (input.contentBlocks || [])
        .map((b) =>
          'text' in b
            ? b.text
            : b.type === 'table'
            ? b.rows
                .map((row) =>
                  row
                    .map((cell) => cell.map((p) => p.text).join('\n'))
                    .join('\t')
                )
                .join('\n')
            : ''
        )
        .join('\n')
    const warnings = []
    if (!text.trim()) warnings.push('內文沒有文字。')
    if (!input.heroImageId) warnings.push('尚未設定首圖。')
    if (!input.sectionId) warnings.push('尚未設定大分類。')
    if (!input.tagIds?.length) warnings.push('尚未設定標籤。')
    if (
      groups.some((blocks) =>
        blocks?.some((b) => b.type === 'image' && !b.caption.trim())
      )
    )
      warnings.push('部分圖片沒有圖說，請確認來源與授權。')
    return {
      valid: true,
      writesPerformed: false,
      title: input.title,
      characterCount: [...text].length,
      imageCount: groups
        .flatMap((blocks) => blocks || [])
        .filter((b) => b.type === 'image').length,
      warnings,
      style: editorialStyle(input.title, text),
    }
  }
  if (name === 'check_photo_duplicates') {
    const { photoId } = submissionSchemas.check_photo_duplicates.parse(args)
    if (!envVar.featureToggle.photoVector)
      throw new ToolError('FEATURE_DISABLED')
    const source = await context.query.Photo.findMany({
      where: { id: { equals: photoId } },
      take: 1,
      query: 'id phash hasImageVector',
    })
    if (!source.length) throw new ToolError('NOT_FOUND')
    const { findExactPHashDuplicatePhotos, findNearPHashDuplicatePhotos } =
      await import('../services/photo-phash-duplicates')
    const { findSimilarPhotos } = await import('../services/photo-similarity')
    const candidates = await Promise.all([
      findExactPHashDuplicatePhotos(context, photoId),
      findNearPHashDuplicatePhotos(context, photoId),
      findSimilarPhotos(context, photoId),
    ])
    const groups = candidates.map((rows) =>
      rows.slice(0, 50).flatMap((row) => (row ? [String(row.id)] : []))
    )
    const ids = [...new Set(groups.flat())]
    const rows = ids.length
      ? await context.query.Photo.findMany({
          where: { id: { in: ids } },
          take: ids.length,
          query: 'id name description imageFile { url }',
        })
      : []
    const visible = new Map(
      rows.map((row) => [
        String(row.id),
        {
          id: row.id,
          name: String(row.name || '').slice(0, 500),
          description: String(row.description || '').slice(0, 2000),
          url: row.imageFile?.url || null,
        },
      ])
    )
    const ready = {
      phash: /^[a-f0-9]{16}$/i.test(source[0].phash || ''),
      vector: source[0].hasImageVector === true,
    }
    return {
      photoId,
      indexReady: ready,
      status: ready.phash && ready.vector ? 'ready' : 'index_incomplete',
      exact: groups[0].flatMap((id) =>
        visible.has(id) ? [visible.get(id)] : []
      ),
      near: groups[1].flatMap((id) =>
        visible.has(id) ? [visible.get(id)] : []
      ),
      similar: groups[2].flatMap((id) =>
        visible.has(id) ? [visible.get(id)] : []
      ),
      note: 'exact 沿用 CMS pHash 距離 0–2 的分組，並非檔案位元組完全相同；索引未完成時請稍後重試。',
    }
  }
  const input =
    name === 'match_post_tags'
      ? submissionSchemas.match_post_tags.parse(args)
      : submissionSchemas.find_related_posts.parse(args)
  const post = await readablePost(context, identity, input.postId)
  if (name === 'match_post_tags') {
    const { afterTagId } = submissionSchemas.match_post_tags.parse(args)
    const rows = await context.query.Tag.findMany({
      where: afterTagId ? { id: { gt: afterTagId } } : {},
      take: 1001,
      orderBy: [{ id: 'asc' }],
      query: 'id name isFeatured',
    })
    const scanned = rows.slice(0, 1000)
    const text = normalize(
      draft
        ? [draft.title, draft.brief, draft.content].join('\n')
        : `${post.title || ''}\n${plain(post.brief)}\n${plain(post.content)}`
    )
    const items = scanned
      .flatMap((tag) => {
        const key = normalize(String(tag.name || '')).trim()
        if (!key) return []
        const occurrences = text.split(key).length - 1
        return occurrences
          ? [
              {
                id: tag.id,
                name: tag.name,
                isFeatured: tag.isFeatured === true,
                occurrences,
              },
            ]
          : []
      })
      .sort(
        (a, b) =>
          b.occurrences - a.occurrences ||
          Number(b.isFeatured) - Number(a.isFeatured) ||
          Number(a.id) - Number(b.id)
      )
      .slice(0, 5)
    return {
      items,
      scannedTags: scanned.length,
      nextAfterTagId:
        rows.length > 1000 ? scanned[scanned.length - 1].id : null,
      method: 'text_match',
      applied: false,
    }
  }
  const tagIds =
    draft?.tagIds ?? (post.tags || []).map((tag: { id: string }) => tag.id)
  const limit = submissionSchemas.find_related_posts.parse(args).limit
  const cutoff = new Date()
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 5)
  const eligible = {
    id: { not: { equals: input.postId } },
    state: { equals: 'published' },
    publishTime: { gte: cutoff.toISOString(), lte: new Date().toISOString() },
  }
  const rows = !tagIds.length
    ? []
    : await context.query.Post.findMany({
        where: {
          AND: [
            ownerFilter(identity),
            { ...eligible, tags: { some: { id: { in: tagIds } } } },
          ],
        },
        take: 101,
        orderBy: [{ publishTime: 'desc' }, { id: 'desc' }],
        query:
          'id title publishTime tags(take: 100, orderBy: { id: asc }) { id name }',
      })
  const candidates = rows.slice(0, 100)
  const frequency = new Map<string, number>()
  for (const row of candidates)
    for (const tag of row.tags || [])
      if (tagIds.includes(tag.id))
        frequency.set(tag.id, (frequency.get(tag.id) || 0) + 1)
  const ranked = candidates
    .map((row) => {
      const sharedTags = (row.tags || []).filter((tag: { id: string }) =>
        tagIds.includes(tag.id)
      )
      return {
        id: row.id,
        title: row.title,
        publishTime: row.publishTime,
        sharedTags,
        score: sharedTags.reduce(
          (sum: number, tag: { id: string }) =>
            sum + 1 / (frequency.get(tag.id) || 1),
          0
        ),
      }
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        Date.parse(b.publishTime) - Date.parse(a.publishTime)
    )
    .slice(0, limit)
  const items = ranked.map((row) => ({ ...row, method: 'tags' }))
  const result = {
    items,
    candidateLimitReached: rows.length > 100,
    applied: false,
  }
  if (items.length >= limit || !envVar.featureToggle.postVector) return result
  const { findPostVectorCandidates } = await import(
    '../services/post-idea-suggestion'
  )
  const vectors = await findPostVectorCandidates({
    context,
    embedding: { postId: Number(input.postId) },
    access: {
      ownerId:
        identity.user.role === 'editor' ? Number(identity.user.id) : null,
    },
  })
  const seen = new Set([input.postId, ...items.map((item) => String(item.id))])
  const ids = vectors.map((v) => String(v.postId)).filter((id) => !seen.has(id))
  if (!ids.length) return result
  // The raw similarity index never grants access. Read labels only through Keystone.
  const visible = await context.query.Post.findMany({
    where: { AND: [ownerFilter(identity), eligible, { id: { in: ids } }] },
    take: ids.length,
    query: 'id title publishTime',
  })
  const byId = new Map(visible.map((row) => [String(row.id), row]))
  const extra = vectors.flatMap(({ postId, distance }) => {
    const id = String(postId)
    const row = byId.get(id)
    if (!row || seen.has(id)) return []
    seen.add(id)
    return [
      {
        id,
        title: row.title,
        publishTime: row.publishTime,
        sharedTags: [],
        method: 'vector',
        distance,
        score: 1 - distance,
      },
    ]
  })
  return { ...result, items: [...items, ...extra].slice(0, limit) }
}
