import { GoogleGenAI } from '@google/genai'
import type { KeystoneContext } from '@keystone-6/core/types'
import { GraphQLError } from 'graphql'
import envVar from '../environment-variables'
import { tagEmbeddingService, toVectorLiteral } from './tag-embedding'

const ALLOWED_ROLES = ['admin', 'moderator', 'editor', 'contributor'] as const
const POST_VECTOR_KIND_DOCUMENT = 'document'
// 餵給 Gemini 做覆蓋面分析的文章數上限與每篇摘要長度，控制 token 與延遲。
const ANALYSIS_POST_LIMIT = 10
const ANALYSIS_PREVIEW_MAX_LENGTH = 320
const COVERAGE_ANALYSIS_TIMEOUT_MS = 30_000
// 混合檢索：字面比對的詞最短長度。
const LEXICAL_MIN_TERM_LENGTH = 2
const CORE_KEYWORD_LIMIT = 3
const KEYWORD_OPTION_LIMIT = 8
const ENTITY_OPTION_LIMIT = 10
const LOCATION_OPTION_LIMIT = 10
const EXCLUDED_CATEGORY_SLUG = 'editorpick'
const EXCLUDED_SECTION_SLUG = 'supplement'
const EXCLUDED_SUPPLEMENT_CATEGORY_SLUGS = [
  'envbooks',
  'photography',
  'naturebooknews',
] as const
const EXCLUDED_SUPPLEMENT_TAG_NAMES = [
  '環境書摘',
  '攝影賞析',
  '自然書訊',
] as const
const BROAD_KEYWORD_BLOCKLIST = new Set([
  '台灣',
  '全球',
  '國內',
  '國際',
  '世界',
])
const GENERIC_STANDALONE_LEXICAL_TERMS = new Set([
  '開發',
  '爭議',
  '政策',
  '政策爭議',
  '開發案',
  '開發爭議',
  '環境部',
  '地方政府',
  '開發商',
  '環保團體',
  '能源局',
])

type PostIdeaStructuredData = {
  normalizedTitle: string
  summary: string
  coreKeywords: string[]
  keywords: string[]
  entities: string[]
  locations: string[]
  timeScope: string
  sectionHints: string[]
  tagHints: string[]
}

type KeywordOptionGroup = 'keyword'
type PostIdeaSearchMode = 'expanded' | 'selected-only'

type KeywordOption = {
  value: string
  label: string
  group: KeywordOptionGroup
}

type AnalysisPointSource = {
  id: string
  title: string
}

type AnalysisPoint = {
  text: string
  sources: AnalysisPointSource[]
}

type PostIdeaCoverageAnalysis = {
  overallAssessment: string
  coveredAngles: AnalysisPoint[]
  keyActors: AnalysisPoint[]
  underexploredAngles: string[]
}

type PostVectorCandidateRow = {
  postId: number
  sourcePreview: string | null
  distance: unknown
}

type PostResult = {
  id: number
  title: string
  subtitle: string | null
  state: string | null
  publishTime: Date
  contentPreview: string | null
  section: { name: string; slug: string } | null
  categories: { name: string; slug: string }[]
  tags: { name: string }[]
}

export type PostIdeaAccess = {
  ownerId: number | null
  readPosts: (args: { where: Record<string, unknown>; take?: number; orderBy?: unknown }) => Promise<PostResult[]>
}

type PostIdeaDebugPost = {
  id: string
  title: string
  distance: number | null
  score: number | null
  lexicalMatch: boolean
  matchedEntities: string[]
  matchedKeywords: string[]
}

type PostIdeaSuggestionDebug = {
  originalInput: string
  queryText: string
  keywordOptions: string[]
  selectedKeywords: string[]
  structured: PostIdeaStructuredData
  anchorTerms: string[]
  conceptTerms: string[]
  lexicalTerms: string[]
  vectorCandidateCount: number
  lexicalPosts: PostIdeaDebugPost[]
  selectedStrong: PostIdeaDebugPost[]
  selectedWeak: PostIdeaDebugPost[]
  analysisPosts: PostIdeaDebugPost[]
  analysisError: string | null
}

type ScoredPostForDebug = {
  post: PostResult
  distance: number | null
  score: number
  lexicalMatch: boolean
  matchedEntities: string[]
  matchedKeywords: string[]
}

const normalizeText = (value: unknown) =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''

const isExcludedSuggestionPost = (post: PostResult) => {
  const categorySlugs = new Set(post.categories.map((item) => item.slug))
  const tagNames = new Set(post.tags.map((item) => item.name))
  if (categorySlugs.has(EXCLUDED_CATEGORY_SLUG)) {
    return true
  }
  if (EXCLUDED_SUPPLEMENT_TAG_NAMES.some((name) => tagNames.has(name))) {
    return true
  }
  return (
    post.section?.slug === EXCLUDED_SECTION_SLUG &&
    EXCLUDED_SUPPLEMENT_CATEGORY_SLUGS.some((slug) =>
      categorySlugs.has(slug)
    )
  )
}

const normalizeStringArray = (value: unknown, limit: number) => {
  if (!Array.isArray(value)) {
    return []
  }

  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    const text = normalizeText(item)
    if (!text) {
      continue
    }
    const key = text.toLowerCase()
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    result.push(text)
    if (result.length >= limit) {
      break
    }
  }
  return result
}

const extractJsonObjectSource = (text: string) => {
  const trimmed = text.trim()
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)```$/i)
  if (fenceMatch) {
    return fenceMatch[1].trim()
  }

  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start >= 0 && end > start) {
    return trimmed.slice(start, end + 1)
  }

  return trimmed
}

const parseStructuredIdea = (text: string): PostIdeaStructuredData => {
  let parsed: unknown
  try {
    parsed = JSON.parse(extractJsonObjectSource(text))
  } catch {
    throw new Error('POST_IDEA_JSON_PARSE_ERROR')
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('POST_IDEA_JSON_NOT_OBJECT')
  }

  const payload = parsed as Record<string, unknown>
  const normalizedTitle = normalizeText(payload.normalizedTitle)
  const summary = normalizeText(payload.summary)

  if (!normalizedTitle && !summary) {
    throw new Error('POST_IDEA_JSON_EMPTY')
  }

  return {
    normalizedTitle,
    summary,
    coreKeywords: normalizeStringArray(
      payload.coreKeywords,
      CORE_KEYWORD_LIMIT
    ),
    keywords: normalizeStringArray(payload.keywords, KEYWORD_OPTION_LIMIT),
    entities: normalizeStringArray(payload.entities, ENTITY_OPTION_LIMIT),
    locations: normalizeStringArray(payload.locations, LOCATION_OPTION_LIMIT),
    timeScope: normalizeText(payload.timeScope),
    sectionHints: normalizeStringArray(payload.sectionHints, 5),
    tagHints: normalizeStringArray(payload.tagHints, 10),
  }
}

const normalizeStructuredIdeaPayload = (
  value: unknown
): PostIdeaStructuredData | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }

  const payload = value as Record<string, unknown>
  const normalizedTitle = normalizeText(payload.normalizedTitle)
  const summary = normalizeText(payload.summary)
  if (!normalizedTitle && !summary) {
    return null
  }

  return {
    normalizedTitle,
    summary,
    coreKeywords: normalizeStringArray(
      payload.coreKeywords,
      CORE_KEYWORD_LIMIT
    ),
    keywords: normalizeStringArray(payload.keywords, KEYWORD_OPTION_LIMIT),
    entities: normalizeStringArray(payload.entities, ENTITY_OPTION_LIMIT),
    locations: normalizeStringArray(payload.locations, LOCATION_OPTION_LIMIT),
    timeScope: normalizeText(payload.timeScope),
    sectionHints: normalizeStringArray(payload.sectionHints, 5),
    tagHints: normalizeStringArray(payload.tagHints, 10),
  }
}

const withTimeout = <T>(
  promise: Promise<T>,
  timeoutMs: number,
  errorMessage: string
) => {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(errorMessage)), timeoutMs)
    }),
  ]).finally(() => clearTimeout(timer))
}

const assertUserCanSuggestPostIdea = (context: KeystoneContext) => {
  const session = context.session as
    | { data?: { role?: string }; itemId?: string | number }
    | undefined

  if (!session?.data) {
    throw new GraphQLError('需要登入', {
      extensions: { code: 'UNAUTHENTICATED' },
    })
  }

  const role = session.data.role
  if (
    !role ||
    !ALLOWED_ROLES.includes(role as (typeof ALLOWED_ROLES)[number])
  ) {
    throw new GraphQLError('沒有權限', { extensions: { code: 'FORBIDDEN' } })
  }
}

async function callGeminiForStructuredIdea(
  input: string
): Promise<PostIdeaStructuredData> {
  if (!envVar.ai.gemini.apiKey) {
    throw new Error('GEMINI_API_KEY_NOT_CONFIGURED')
  }

  const ai = new GoogleGenAI({})
  const prompt = `你是環境與公共議題媒體的資深編輯。請將使用者正在發想的報題提案整理成可搜尋既有文章資料庫的 JSON。

請只輸出 JSON 物件，不要 Markdown，不要額外說明。格式如下：
{
  "normalizedTitle": "用一句完整中文標題整理報題方向",
  "summary": "用 1 到 3 句整理核心議題、衝突、可能角度",
  "coreKeywords": ["1 到 3 個供系統逐字過濾文章的必要搜尋錨點"],
  "keywords": ["最多 8 個可供使用者勾選的議題角度，不要重複 coreKeywords，避免機關名稱、人物、國家範圍或過於抽象的詞"],
  "entities": ["人物、機關、組織、公司"],
  "locations": ["地點"],
  "timeScope": "近期、歷史脈絡、長期追蹤，或空字串",
  "sectionHints": ["可能適用的頻道或主題分類"],
  "tagHints": ["可能適用的標籤"]
}

coreKeywords 規則：
- coreKeywords 會被系統當成逐字硬門檻，不是題目摘要。使用最少數量的核心詞；只要一個詞已能辨識主題，就只輸出一個。
- 不得加入使用者未寫出的政策、立場、影響、成效、對象或上位概念。例如輸入「塑膠袋」，只能輸出「塑膠袋」，不得補上「減量政策」。
- 「政策、保育、爭議、成效、影響、韌性、責任、能力、健康、地景」通常是分析角度，應放在 keywords，不要作為核心詞。
- 只有在拿掉第二個概念後，搜尋會明顯變成另一個題目，而且既有文章通常會直接寫出該詞時，才輸出第二個核心詞。
- 優先沿用使用者原文，不要自行改寫成更寬泛的上位概念，也不要為了完整重述題目而列滿三個核心詞。
- 若概念有很多常見寫法，且要求逐字命中會漏掉相關文章，將它放入 keywords，不要列為核心詞。
- 例外：若第三個詞是第二個必要概念的常見替代表述，可以列三個，讓搜尋涵蓋不同寫法。

範例：
- 「塑膠袋」→ coreKeywords: ["塑膠袋"]
- 「塑膠袋減量政策成效」→ coreKeywords: ["塑膠袋"]；keywords 可包含「減塑」「限塑」「政策成效」
- 「知本濕地太陽光電開發爭議」→ coreKeywords: ["知本濕地"]；keywords 可包含「太陽光電」「開發爭議」
- 「AI資料中心與能源韌性」→ coreKeywords: ["AI資料中心"]；keywords 可包含「能源韌性」「電力需求」「電網」
- 「石虎路殺」→ coreKeywords: ["石虎", "路殺"]
- 「河川整治造成原生魚類棲地破碎」→ coreKeywords: ["河川整治", "原生魚類"]
- 「光電板退役後的回收制度」→ coreKeywords: ["光電板", "退役", "回收"]
- 「氣候變遷下高山森林物種遷徙與保育廊道」→ coreKeywords: ["高山森林", "物種遷徙", "保育廊道"]
- 「都市樹木修剪規範如何兼顧防災與老樹健康」→ coreKeywords: ["都市樹木"]；keywords 可包含「樹木修剪」「防災」「老樹健康」

keywords 規則：
- 放入報題的重要分析角度、原因、影響、制度與同義表述。
- 最多 8 個，避免過於抽象或與題目無關的聯想。
- 不要加入輸入中沒有依據的新議題。

使用者輸入：
${input}`

  const result = await ai.models.generateContent({
    model: envVar.ai.gemini.model,
    contents: prompt,
    config: { temperature: 0 },
  })

  const text = result.text?.trim()
  if (!text) {
    throw new Error('POST_IDEA_LLM_EMPTY_RESPONSE')
  }

  return parseStructuredIdea(text)
}

const buildIdeaQueryText = (
  originalInput: string,
  structured: PostIdeaStructuredData,
  selectedKeywords?: string[]
) => {
  return [
    `原始輸入：${originalInput}`,
    `整理後標題：${structured.normalizedTitle}`,
    `摘要：${structured.summary}`,
    `主題核心：${structured.coreKeywords.join('、')}`,
    selectedKeywords && selectedKeywords.length > 0
      ? `使用者確認要比對的關鍵詞：${selectedKeywords.join('、')}`
      : '',
    `關鍵詞：${structured.keywords.join('、')}`,
    `實體：${structured.entities.join('、')}`,
    `地點：${structured.locations.join('、')}`,
    `時間範圍：${structured.timeScope}`,
    `分類提示：${structured.sectionHints.join('、')}`,
    `標籤提示：${structured.tagHints.join('、')}`,
  ]
    .filter((line) => !line.endsWith('：'))
    .join('\n')
}

const buildSelectedOnlyQueryText = (
  originalInput: string,
  selectedKeywords: string[],
  coreKeywords: string[]
) =>
  [
    `原始輸入：${originalInput}`,
    `主題核心：${coreKeywords.join('、')}`,
    `使用者確認要比對的關鍵詞：${selectedKeywords.join('、')}`,
  ].join('\n')

const collectKeywordOptions = (
  structured: PostIdeaStructuredData
): KeywordOption[] => {
  const groups: { group: KeywordOptionGroup; values: string[] }[] = [
    { group: 'keyword', values: structured.keywords },
  ]
  const seen = new Set<string>()
  const options: KeywordOption[] = []
  for (const { group, values } of groups) {
    for (const value of values) {
      const label = normalizeText(value)
      if (!label) {
        continue
      }
      const key = label.toLowerCase()
      if (seen.has(key)) {
        continue
      }
      if (BROAD_KEYWORD_BLOCKLIST.has(label)) {
        continue
      }
      seen.add(key)
      options.push({ value: label, label, group })
    }
  }
  return options
}

const normalizeSelectedKeywords = (value: unknown) =>
  normalizeStringArray(value, 30)

const toFiniteDistance = (value: unknown) => {
  const distance = Number(value)
  return Number.isFinite(distance) ? distance : null
}

const summarizeDebugPost = (
  result: ScoredPostForDebug
): PostIdeaDebugPost => ({
  id: String(result.post.id),
  title: result.post.title,
  distance: result.distance,
  score: result.score,
  lexicalMatch: result.lexicalMatch,
  matchedEntities: result.matchedEntities,
  matchedKeywords: result.matchedKeywords,
})

const summarizeRawPost = (post: PostResult): PostIdeaDebugPost => ({
  id: String(post.id),
  title: post.title,
  distance: null,
  score: null,
  lexicalMatch: true,
  matchedEntities: [],
  matchedKeywords: [],
})

export async function findPostVectorCandidates({
  context,
  embedding,
  access,
}: {
  context: KeystoneContext
  embedding: number[] | { postId: number }
  access?: Pick<PostIdeaAccess, 'ownerId'>
}) {
  const config = envVar.postIdeaSuggestion
  // For related articles reuse the stored document vector inside PostgreSQL.
  // Only the two fixed SQL fragments vary. IDs and model names remain bound.
  const byPost = !Array.isArray(embedding)
  const target = byPost
    ? `(SELECT src.embedding FROM "PostVector" src
         JOIN "Post" source_post ON source_post.id = src."post"
         WHERE src."post" = $1::int AND src.kind = $2 AND src.model = $3
           AND ($9::int IS NULL OR source_post."createdBy" = $9))`
    : 'CAST($1 AS vector)'
  const published = byPost
    ? `AND pv."post" <> $1::int AND owner_post.state = 'published'
       AND owner_post."publishTime" BETWEEN (NOW() AT TIME ZONE 'UTC') - INTERVAL '5 years'
                                         AND (NOW() AT TIME ZONE 'UTC')`
    : ''
  const rows = (await context.prisma.$queryRawUnsafe(
    `SELECT pv."post" AS "postId",
            pv."sourcePreview",
            pv."embedding" <=> ${target} AS distance
     FROM "PostVector" pv
     JOIN "Post" owner_post ON owner_post.id = pv."post"
     WHERE ($9::int IS NULL OR owner_post."createdBy" = $9)
       ${published}
       AND pv."kind" = $2
       AND pv."model" = $3
       AND pv."embedding" IS NOT NULL
       AND (pv."embedding" <=> ${target}) <= $4
       AND NOT EXISTS (
         SELECT 1
         FROM "_Category_posts" cp
         JOIN "Category" c ON c."id" = cp."A"
         LEFT JOIN "Section" s ON s."id" = c."section"
         WHERE cp."B" = pv."post"
           AND (
             c."slug" = $5
             OR (s."slug" = $6 AND c."slug" = ANY($7::text[]))
           )
       )
     ORDER BY pv."embedding" <=> ${target} ASC
     LIMIT $8`,
    byPost ? embedding.postId : toVectorLiteral(embedding),
    POST_VECTOR_KIND_DOCUMENT,
    envVar.tagEmbedding.vertex.model,
    config.maxDistance,
    EXCLUDED_CATEGORY_SLUG,
    EXCLUDED_SECTION_SLUG,
    [...EXCLUDED_SUPPLEMENT_CATEGORY_SLUGS],
    config.candidateLimit,
    access?.ownerId ?? null
  )) as PostVectorCandidateRow[]

  return rows
    .map((row) => {
      const postId = Number(row.postId)
      const distance = toFiniteDistance(row.distance)
      if (!Number.isFinite(postId) || distance === null) {
        return null
      }
      return {
        postId,
        sourcePreview: row.sourcePreview ?? '',
        distance,
      }
    })
    .filter(
      (
        row
      ): row is { postId: number; sourcePreview: string; distance: number } =>
        Boolean(row)
    )
}

const includesTerm = (text: string, term: string) =>
  Boolean(term) && text.toLowerCase().includes(term.toLowerCase())

type WordSegment = {
  segment: string
  isWordLike?: boolean
}

type WordSegmenter = {
  segment(input: string): Iterable<WordSegment>
}

type SegmenterConstructor = new (
  locale: string,
  options: { granularity: 'word' }
) => WordSegmenter

const segmentInputTerms = (input: string) => {
  const terms: string[] = []
  const normalized = normalizeText(input)
  if (!normalized) {
    return terms
  }

  if (normalized.length <= 24) {
    terms.push(normalized)
  }

  const intlWithSegmenter = globalThis.Intl as typeof Intl & {
    Segmenter?: SegmenterConstructor
  }
  if (intlWithSegmenter?.Segmenter) {
    const segmenter = new intlWithSegmenter.Segmenter('zh-TW', {
      granularity: 'word',
    })
    for (const segment of segmenter.segment(normalized)) {
      if (segment.isWordLike) {
        terms.push(segment.segment)
      }
    }
  } else {
    terms.push(...normalized.split(/[，。！？、；：,.!?\s]+/))
  }

  return terms
}

const collectInputAnchorTerms = (
  originalInput: string,
  selectedKeywords: string[]
) => {
  const input = normalizeText(originalInput)
  if (!input) {
    return []
  }

  const anchors = input.length <= 24 ? [input] : []
  // The complete idea is useful when an article contains the exact phrase, but
  // it must not be the only anchor. For example, articles about "塑膠袋" rarely
  // contain the full input "塑膠袋減量政策成效" verbatim.
  anchors.push(
    ...segmentInputTerms(input).filter(
      (term) => term.length >= 3 && !isGenericStandaloneTerm(term)
    )
  )
  for (const keyword of selectedKeywords) {
    const text = normalizeText(keyword)
    if (!text || !input.includes(text)) {
      continue
    }
    for (const part of input.split(text)) {
      const anchor = normalizeText(part)
      if (anchor.length >= LEXICAL_MIN_TERM_LENGTH && anchor.length <= 10) {
        anchors.push(anchor)
      }
    }
  }
  return anchors
}

const uniqueSearchTerms = (raw: string[]) => {
  const seen = new Set<string>()
  const terms: string[] = []
  for (const item of raw) {
    const text = normalizeText(item)
    if (text.length < LEXICAL_MIN_TERM_LENGTH) {
      continue
    }
    const key = text.toLowerCase()
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    terms.push(text)
  }
  return terms
}

const isGenericStandaloneTerm = (term: string) =>
  term.length < 3 || GENERIC_STANDALONE_LEXICAL_TERMS.has(term)

const isValidCoreKeyword = (term: string) =>
  term.length >= LEXICAL_MIN_TERM_LENGTH &&
  !GENERIC_STANDALONE_LEXICAL_TERMS.has(term)

const resolveCoreKeywords = (
  structured: PostIdeaStructuredData,
  originalInput: string
) => {
  const provided = uniqueSearchTerms(structured.coreKeywords).filter(
    isValidCoreKeyword
  )
  if (provided.length > 0) {
    return provided.slice(0, CORE_KEYWORD_LIMIT)
  }

  const namedSubjects = uniqueSearchTerms([
    ...structured.locations,
    ...structured.entities,
  ]).filter((term) => originalInput.includes(term))
  if (namedSubjects.length > 0) {
    return namedSubjects.slice(0, CORE_KEYWORD_LIMIT)
  }

  const segmented = segmentInputTerms(originalInput).filter(
    (term) => term.length >= 3 && !isGenericStandaloneTerm(term)
  )
  return segmented.slice(0, CORE_KEYWORD_LIMIT)
}

// 將使用者原始發想拆成搜尋訊號；實際清單必須同時命中核心詞與勾選角度。
const collectLexicalSearchTerms = (
  structured: PostIdeaStructuredData,
  originalInput: string,
  selectedKeywords: string[] = []
) => {
  const normalizedInput = normalizeText(originalInput)
  const inputAnchors = collectInputAnchorTerms(normalizedInput, selectedKeywords)
  const locationTerms = structured.locations.filter((term) =>
    normalizedInput.includes(term)
  )
  const entityTerms = structured.entities.filter((term) =>
    normalizedInput.includes(term)
  )
  const selectedInputTerms = selectedKeywords.filter((term) =>
    normalizedInput.includes(term)
  )
  const structuredAnchorTerms = uniqueSearchTerms([
    ...locationTerms,
    ...entityTerms,
    ...selectedInputTerms,
  ])
  const inputAnchorsWithStructuredAnchor =
    structuredAnchorTerms.length > 0
      ? inputAnchors.filter((term) =>
          structuredAnchorTerms.some(
            (anchor) => term.includes(anchor) || anchor.includes(term)
          )
        )
      : inputAnchors
  const isSelectedKeywordFragment = (term: string) =>
    selectedKeywords.some(
      (keyword) =>
        keyword.length > term.length &&
        keyword.toLowerCase().includes(term.toLowerCase())
    )
  const anchorTerms = uniqueSearchTerms([
    ...structuredAnchorTerms,
    ...inputAnchorsWithStructuredAnchor,
  ]).filter(
    (term) =>
      !selectedKeywords.some(
        (keyword) =>
          keyword.toLowerCase() === term.toLowerCase() &&
          !selectedInputTerms.some(
            (inputTerm) => inputTerm.toLowerCase() === term.toLowerCase()
          )
      ) &&
      !isGenericStandaloneTerm(term) &&
      !isSelectedKeywordFragment(term)
  )
  const conceptTerms = uniqueSearchTerms([
    ...selectedKeywords,
    ...structured.keywords,
    ...structured.entities,
  ])
  const fallbackConceptTerms = conceptTerms.filter(
    (term) => !isGenericStandaloneTerm(term)
  )
  const coreTerms = uniqueSearchTerms(structured.coreKeywords).filter(
    isValidCoreKeyword
  )

  return {
    anchorTerms,
    coreTerms: coreTerms.length > 0 ? coreTerms : anchorTerms,
    angleTerms: uniqueSearchTerms(selectedKeywords),
    conceptTerms,
    fallbackConceptTerms,
    lexicalTerms: uniqueSearchTerms([
      ...coreTerms,
      ...anchorTerms,
      ...conceptTerms,
    ]),
  }
}

const collectSelectedOnlySearchTerms = (
  originalInput: string,
  selectedKeywords: string[],
  coreKeywords: string[]
) => {
  const anchorTerms = uniqueSearchTerms([
    normalizeText(originalInput),
    ...selectedKeywords,
  ])
  return {
    anchorTerms,
    coreTerms: uniqueSearchTerms(coreKeywords),
    angleTerms: uniqueSearchTerms(selectedKeywords),
    conceptTerms: [...anchorTerms],
    fallbackConceptTerms: [...anchorTerms],
    lexicalTerms: uniqueSearchTerms([
      ...coreKeywords,
      ...anchorTerms,
      ...selectedKeywords,
    ]),
  }
}

const buildSelectedOnlyStructuredData = (
  originalInput: string,
  selectedKeywords: string[],
  coreKeywords: string[]
): PostIdeaStructuredData => ({
  normalizedTitle: originalInput,
  summary: '',
  coreKeywords,
  keywords: uniqueSearchTerms([originalInput, ...selectedKeywords]),
  entities: [],
  locations: [],
  timeScope: '',
  sectionHints: [],
  tagHints: [],
})

const POST_SELECT_FIELDS = {
  id: true,
  title: true,
  subtitle: true,
  state: true,
  publishTime: true,
  contentPreview: true,
  section: { select: { name: true, slug: true } },
  categories: { select: { name: true, slug: true } },
  tags: { select: { name: true } },
} as const

// MCP reads use an ACL adapter before any content is scored or sent to Gemini.
async function readIdeaPosts(
  context: KeystoneContext,
  args: {
    where: Record<string, unknown>
    select: typeof POST_SELECT_FIELDS
    take?: number
    orderBy?: unknown
  },
  access?: PostIdeaAccess
): Promise<PostResult[]> {
  if (access) {
    return access.readPosts({
      where: args.where,
      take: args.take,
      orderBy: args.orderBy,
    })
  }
  return context.prisma.Post.findMany(args)
}

// 先放寬取得核心詞或勾選角度有命中的文章，最後再依核心位置、
// 勾選詞命中數及向量距離排序，避免候選階段過早漏掉文章。
async function findLexicalPosts({
  context,
  coreTerms,
  angleTerms,
  fallbackConceptTerms,
  limit,
  access,
}: {
  access?: PostIdeaAccess
  context: KeystoneContext
  coreTerms: string[]
  angleTerms: string[]
  fallbackConceptTerms: string[]
  limit: number
}): Promise<PostResult[]> {
  const requiredCoreTerms =
    coreTerms.length > 0 ? coreTerms : fallbackConceptTerms
  if (requiredCoreTerms.length === 0) {
    return []
  }
  const coreStrongConditions = requiredCoreTerms.flatMap((term) => [
    { title: { contains: term } },
    { subtitle: { contains: term } },
    { tags: { some: { name: { contains: term } } } },
  ])
  const coreBodyConditions = requiredCoreTerms.map((term) => ({
    contentPreview: { contains: term },
  }))
  const angleConditions = angleTerms.flatMap((term) => [
    { title: { contains: term } },
    { subtitle: { contains: term } },
    { contentPreview: { contains: term } },
    { tags: { some: { name: { contains: term } } } },
  ])
  const findPosts = async (
    conditions: Array<(typeof angleConditions)[number]>
  ) =>
    (await readIdeaPosts(context, {
      where: {
        AND: [
          { OR: conditions },
          {
            NOT: {
              OR: [
                {
                  categories: {
                    some: {
                      OR: [
                        { slug: { equals: EXCLUDED_CATEGORY_SLUG } },
                        {
                          AND: [
                            {
                              slug: {
                                in: [...EXCLUDED_SUPPLEMENT_CATEGORY_SLUGS],
                              },
                            },
                            {
                              section: {
                                slug: { equals: EXCLUDED_SECTION_SLUG },
                              },
                            },
                          ],
                        },
                      ],
                    },
                  },
                },
                {
                  tags: {
                    some: {
                      name: { in: [...EXCLUDED_SUPPLEMENT_TAG_NAMES] },
                    },
                  },
                },
              ],
            },
          },
        ],
      },
      select: POST_SELECT_FIELDS,
      take: limit,
      orderBy: { publishTime: 'desc' },
    }, access)) as PostResult[]

  // 核心文章與泛角度文章分開取，避免大量近期角度文章把較舊的核心文章
  // 擠出候選池，導致它們沒有機會進入後續的相關性排序。
  const [coreStrongPosts, coreBodyPosts, anglePosts] = await Promise.all([
    findPosts(coreStrongConditions),
    findPosts(coreBodyConditions),
    angleConditions.length > 0 ? findPosts(angleConditions) : [],
  ])
  return [
    ...new Map(
      [...coreStrongPosts, ...coreBodyPosts, ...anglePosts].map((post) => [
        post.id,
        post,
      ])
    ).values(),
  ]
}

// 針對指定文章補查向量距離（給字面命中、但不在向量候選裡的文章用）。
async function findVectorDistancesForPosts({
  context,
  embedding,
  postIds,
}: {
  context: KeystoneContext
  embedding: number[]
  postIds: number[]
}) {
  const map = new Map<number, { distance: number; sourcePreview: string }>()
  if (postIds.length === 0) {
    return map
  }
  const rows = (await context.prisma.$queryRawUnsafe(
    `SELECT pv."post" AS "postId",
            pv."sourcePreview",
            pv."embedding" <=> CAST($1 AS vector) AS distance
     FROM "PostVector" pv
     WHERE pv."kind" = $2
       AND pv."model" = $3
       AND pv."embedding" IS NOT NULL
       AND pv."post" = ANY($4::int[])`,
    toVectorLiteral(embedding),
    POST_VECTOR_KIND_DOCUMENT,
    envVar.tagEmbedding.vertex.model,
    postIds
  )) as PostVectorCandidateRow[]

  for (const row of rows) {
    const postId = Number(row.postId)
    const distance = toFiniteDistance(row.distance)
    if (!Number.isFinite(postId) || distance === null) {
      continue
    }
    map.set(postId, { distance, sourcePreview: row.sourcePreview ?? '' })
  }
  return map
}

const scorePost = ({
  post,
  sourcePreview,
  distance,
  lexicalMatch,
  matchedEntities,
  structured,
}: {
  post: PostResult
  sourcePreview: string
  distance: number | null
  lexicalMatch: boolean
  matchedEntities: string[]
  structured: PostIdeaStructuredData
}) => {
  const relationText = [
    post.section?.name ?? '',
    ...post.categories.map((item) => item.name),
    ...post.tags.map((item) => item.name),
  ].join(' ')
  const searchableText = [
    post.title,
    post.subtitle ?? '',
    post.contentPreview ?? '',
    sourcePreview,
    relationText,
  ].join(' ')

  const keywordTerms = [
    ...structured.keywords,
    ...structured.entities,
    ...structured.locations,
  ]
  const matchedKeywords = keywordTerms.filter((term) =>
    includesTerm(searchableText, term)
  )
  const matchedHints = [
    ...structured.sectionHints,
    ...structured.tagHints,
  ].filter((term) => includesTerm(relationText, term))

  // distance 為 null 代表這篇是「字面命中但沒有向量距離」（例如沒有 embedding）。
  const similarity =
    distance === null ? null : Math.max(0, Math.min(1, 1 - distance))
  const similarityBase = similarity ?? 0.5
  const keywordScore =
    keywordTerms.length > 0 ? matchedKeywords.length / keywordTerms.length : 0
  const hintTerms = [...structured.sectionHints, ...structured.tagHints]
  const hintScore =
    hintTerms.length > 0 ? matchedHints.length / hintTerms.length : 0
  const lexicalScore = lexicalMatch ? 1 : 0
  const score =
    similarityBase * 0.58 +
    lexicalScore * 0.24 +
    keywordScore * 0.12 +
    hintScore * 0.06

  return {
    post,
    sourcePreview,
    distance,
    similarity,
    score,
    lexicalMatch,
    matchedEntities,
    matchedKeywords,
    matchedHints,
  }
}

const takeUniqueScoredPosts = (
  target: ReturnType<typeof scorePost>[],
  posts: ReturnType<typeof scorePost>[],
  limit: number
) => {
  const seen = new Set(target.map((item) => item.post.id))
  for (const item of posts) {
    if (seen.has(item.post.id)) {
      continue
    }
    seen.add(item.post.id)
    target.push(item)
    if (target.length >= limit) {
      break
    }
  }
}

const selectAnalysisPosts = ({
  selectedStrong,
  scored,
  anchorTerms,
}: {
  selectedStrong: ReturnType<typeof scorePost>[]
  scored: ReturnType<typeof scorePost>[]
  anchorTerms: string[]
}) => {
  const anchorSet = new Set(anchorTerms.map((term) => term.toLowerCase()))
  const hasAnchorMatch = (item: ReturnType<typeof scorePost>) =>
    item.matchedEntities.some((term) => anchorSet.has(term.toLowerCase()))
  const selected: ReturnType<typeof scorePost>[] = []

  takeUniqueScoredPosts(
    selected,
    selectedStrong.filter(hasAnchorMatch),
    ANALYSIS_POST_LIMIT
  )
  takeUniqueScoredPosts(
    selected,
    selectedStrong.filter((item) => item.distance !== null),
    ANALYSIS_POST_LIMIT
  )
  takeUniqueScoredPosts(selected, selectedStrong, ANALYSIS_POST_LIMIT)
  takeUniqueScoredPosts(selected, scored, ANALYSIS_POST_LIMIT)

  return selected.slice(0, ANALYSIS_POST_LIMIT)
}

const truncateForAnalysis = (value: string) =>
  value.length > ANALYSIS_PREVIEW_MAX_LENGTH
    ? `${value.slice(0, ANALYSIS_PREVIEW_MAX_LENGTH)}…`
    : value

const parseAnalysisPoints = (
  value: unknown,
  fedPosts: { post: PostResult }[],
  limit: number
): AnalysisPoint[] => {
  if (!Array.isArray(value)) {
    return []
  }
  const points: AnalysisPoint[] = []
  for (const raw of value) {
    if (!raw) {
      continue
    }
    let text = ''
    let rawSources: unknown[] = []
    if (typeof raw === 'string') {
      text = normalizeText(raw)
    } else if (typeof raw === 'object') {
      const obj = raw as Record<string, unknown>
      text = normalizeText(obj.text ?? obj.point ?? obj.angle ?? obj.actor)
      if (Array.isArray(obj.sources)) {
        rawSources = obj.sources
      }
    }
    if (!text) {
      continue
    }
    text = replaceInternalPostReferences(text, fedPosts)
    const seen = new Set<string>()
    const sources: AnalysisPointSource[] = []
    for (const n of rawSources) {
      const idx = Number(n)
      if (!Number.isInteger(idx) || idx < 1 || idx > fedPosts.length) {
        continue
      }
      const post = fedPosts[idx - 1].post
      const id = String(post.id)
      if (seen.has(id)) {
        continue
      }
      seen.add(id)
      sources.push({ id, title: post.title })
    }
    points.push({ text, sources })
    if (points.length >= limit) {
      break
    }
  }
  return points
}

const replaceInternalPostReferences = (
  value: unknown,
  fedPosts: { post: PostResult }[]
) => {
  const text = normalizeText(value)
  if (!text) {
    return ''
  }

  const replacementFor = (match: string, rawIndex: string) => {
    const index = Number(rawIndex)
    const post = Number.isInteger(index) ? fedPosts[index - 1]?.post : null
    return post ? `〈${post.title}〉` : match
  }

  return text
    .replace(/第\s*([1-9]\d*)\s*(?:篇|則)?\s*報導/g, replacementFor)
    .replace(/報導\s*([1-9]\d*)/g, replacementFor)
}

const parseCoverageAnalysis = (
  text: string,
  fedPosts: { post: PostResult }[]
): PostIdeaCoverageAnalysis => {
  let parsed: unknown
  try {
    parsed = JSON.parse(extractJsonObjectSource(text))
  } catch {
    throw new Error('POST_IDEA_ANALYSIS_JSON_PARSE_ERROR')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('POST_IDEA_ANALYSIS_JSON_NOT_OBJECT')
  }
  const payload = parsed as Record<string, unknown>
  return {
    overallAssessment: replaceInternalPostReferences(
      payload.overallAssessment,
      fedPosts
    ),
    coveredAngles: parseAnalysisPoints(payload.coveredAngles, fedPosts, 12),
    keyActors: parseAnalysisPoints(payload.keyActors, fedPosts, 12),
    underexploredAngles: normalizeStringArray(
      payload.underexploredAngles,
      12
    ).map((item) => replaceInternalPostReferences(item, fedPosts)),
  }
}

async function callGeminiForCoverageAnalysis({
  originalInput,
  structured,
  posts,
}: {
  originalInput: string
  structured: PostIdeaStructuredData
  posts: { post: PostResult; sourcePreview: string }[]
}): Promise<PostIdeaCoverageAnalysis | null> {
  if (posts.length === 0) {
    return null
  }
  if (!envVar.ai.gemini.apiKey) {
    throw new Error('GEMINI_API_KEY_NOT_CONFIGURED')
  }

  const ai = new GoogleGenAI({})
  const fedPosts = posts.slice(0, ANALYSIS_POST_LIMIT)
  const articleLines = fedPosts
    .map((item, index) => {
      const post = item.post
      const categories = post.categories.map((c) => c.name).join('、')
      const tags = post.tags.map((t) => t.name).join('、')
      const summary = truncateForAnalysis(
        normalizeText(post.contentPreview ?? '') ||
          normalizeText(item.sourcePreview)
      )
      return [
        `${index + 1}. 〈${normalizeText(post.title)}〉`,
        post.subtitle ? `副標：${normalizeText(post.subtitle)}` : '',
        post.section?.name ? `分類：${post.section.name}` : '',
        categories ? `子分類：${categories}` : '',
        tags ? `標籤：${tags}` : '',
        summary ? `摘要：${summary}` : '',
      ]
        .filter(Boolean)
        .join('｜')
    })
    .join('\n')

  const prompt = `你是環境與公共議題媒體的資深編輯。使用者正在發想一個新報題，系統已從資料庫撈出語意最相近的既有報導（如下，每篇都有編號）。請你「讀完這些既有報導」後，給編輯一份完整的判斷：這個題目在我們的資料庫裡被報導的概況、值不值得做、以及最好的切入點在哪。

使用者報題發想：
${originalInput}

系統理解的方向（供參考）：${structured.normalizedTitle}｜${structured.summary}

既有相關報導（已編號）：
${articleLines}

請只輸出 JSON 物件，不要 Markdown，不要額外說明。格式如下：
{
  "overallAssessment": "用 2 到 4 句做整體判斷：這題目在既有報導中的覆蓋程度、是否已被充分報過、新報題值不值得做、建議的切入方向",
  "coveredAngles": [
    { "text": "既有報導已涵蓋的具體面向或切角", "sources": [出處報導的編號，至少一個] }
  ],
  "keyActors": [
    { "text": "反覆出現或關鍵的機構、組織、人物，附一句角色說明", "sources": [出現的報導編號] }
  ],
  "underexploredAngles": ["尚未被充分探討、值得新報導切入的面向（這是缺口，不需標來源）"]
}

規則：
- coveredAngles 與 keyActors 的每一點，都必須在 sources 用上面報導的「編號」標出是從哪幾篇看出來的，至少一篇；不要杜撰沒列在上面的內容。
- 編號只可以放在 sources 陣列，不要在 overallAssessment、coveredAngles.text、keyActors.text 或 underexploredAngles 文字中寫「報導 1」「第 2 篇報導」這類內部編號；需要提到文章時，請直接寫文章標題。
- 條目數量依實際內容而定，不要為了整齊硬湊；每個欄位的條數本來就會不一樣，沒有的就少列或給空陣列 []。`

  const result = await ai.models.generateContent({
    model: envVar.ai.gemini.model,
    contents: prompt,
  })

  const text = result.text?.trim()
  if (!text) {
    throw new Error('POST_IDEA_ANALYSIS_LLM_EMPTY_RESPONSE')
  }

  return parseCoverageAnalysis(text, fedPosts)
}

export async function suggestPostIdea(
  context: KeystoneContext,
  input: string,
  selectedKeywordsInput?: string[] | null,
  structuredInput?: unknown,
  searchModeInput?: string | null,
  access?: PostIdeaAccess
) {
  assertUserCanSuggestPostIdea(context)

  if (!envVar.featureToggle.postVector) {
    throw new GraphQLError('報題建議功能目前已停用', {
      extensions: { code: 'FEATURE_DISABLED' },
    })
  }

  const originalInput = normalizeText(input)
  if (originalInput.length < 3) {
    throw new GraphQLError('至少輸入 3 個字才能送出', {
      extensions: { code: 'BAD_USER_INPUT' },
    })
  }

  const selectedKeywords =
    selectedKeywordsInput == null
      ? undefined
      : normalizeSelectedKeywords(selectedKeywordsInput)
  const searchMode: PostIdeaSearchMode =
    searchModeInput === 'selected-only' ? 'selected-only' : 'expanded'
  let structured = normalizeStructuredIdeaPayload(structuredInput)
  if (!structured) {
    try {
      structured = await callGeminiForStructuredIdea(originalInput)
    } catch (error) {
      console.error('[post-idea-suggestion] Gemini error', error)
      if (error instanceof Error) {
        if (error.message === 'GEMINI_API_KEY_NOT_CONFIGURED') {
          throw new GraphQLError('AI 服務未設定 API 金鑰', {
            extensions: { code: 'CONFIG_ERROR' },
          })
        }
        if (error.message.startsWith('POST_IDEA_JSON_')) {
          throw new GraphQLError('AI 回傳的報題結構格式異常，請再試一次', {
            extensions: { code: 'GEMINI_PARSE_ERROR' },
          })
        }
      }
      throw new GraphQLError('AI 服務暫時無法使用，請稍後再試', {
        extensions: { code: 'AI_ERROR' },
      })
    }
  }
  structured = {
    ...structured,
    coreKeywords: resolveCoreKeywords(structured, originalInput),
  }
  let keywordOptions =
    selectedKeywords === undefined
      ? collectKeywordOptions(structured)
      : selectedKeywords.map((keyword) => ({
          value: keyword,
          label: keyword,
          group: 'keyword' as const,
        }))
  if (keywordOptions.length === 0) {
    keywordOptions = [
      {
        value: originalInput,
        label: originalInput,
        group: 'keyword',
      },
    ]
  }

  if (selectedKeywords === undefined) {
    const queryText = buildIdeaQueryText(originalInput, structured)
    return {
      structured,
      queryText,
      keywordOptions,
      needsKeywordSelection: true,
      weakMatch: false,
      results: [],
      analysis: null,
      searchMode,
      debug: {
        originalInput,
        queryText,
        keywordOptions: keywordOptions.map((option) => option.value),
        selectedKeywords: [],
        structured,
        anchorTerms: [],
        conceptTerms: [],
        lexicalTerms: [],
        vectorCandidateCount: 0,
        lexicalPosts: [],
        selectedStrong: [],
        selectedWeak: [],
        analysisPosts: [],
        analysisError: null,
      } as PostIdeaSuggestionDebug,
    }
  }

  if (selectedKeywords.length === 0) {
    throw new GraphQLError('請至少選擇一個要比對的關鍵詞', {
      extensions: { code: 'BAD_USER_INPUT' },
    })
  }

  const coreKeywords = resolveCoreKeywords(structured, originalInput)
  if (coreKeywords.length === 0) {
    throw new GraphQLError('請至少保留一個主題核心詞', {
      extensions: { code: 'BAD_USER_INPUT' },
    })
  }
  structured = { ...structured, coreKeywords }

  const comparisonStructured =
    searchMode === 'selected-only'
      ? buildSelectedOnlyStructuredData(
          originalInput,
          selectedKeywords,
          coreKeywords
        )
      : structured
  const queryText =
    searchMode === 'selected-only'
      ? buildSelectedOnlyQueryText(
          originalInput,
          selectedKeywords,
          coreKeywords
        )
      : buildIdeaQueryText(originalInput, structured, selectedKeywords)
  const config = envVar.postIdeaSuggestion

  let embedding: number[] = []
  let vectorCandidates: Awaited<ReturnType<typeof findPostVectorCandidates>> =
    []
  try {
    embedding = await tagEmbeddingService.generateVertexEmbedding(queryText)
    vectorCandidates = await findPostVectorCandidates({ context, embedding, access })
  } catch (error) {
    console.error('[post-idea-suggestion] vector search error', error)
    throw new GraphQLError('無法查詢文章向量，請稍後再試', {
      extensions: { code: 'VECTOR_SEARCH_ERROR' },
    })
  }

  // 混合檢索：用實體／地點對標題等做字面比對，補上向量沒撈到的具體場域文章。
  const lexicalSearchTerms =
    searchMode === 'selected-only'
      ? collectSelectedOnlySearchTerms(
          originalInput,
          selectedKeywords,
          coreKeywords
        )
      : collectLexicalSearchTerms(structured, originalInput, selectedKeywords)
  const {
    anchorTerms,
    coreTerms,
    angleTerms,
    conceptTerms,
    fallbackConceptTerms,
    lexicalTerms,
  } = lexicalSearchTerms
  let lexicalPosts: PostResult[] = []
  try {
    lexicalPosts = await findLexicalPosts({
      context,
      coreTerms,
      angleTerms,
      fallbackConceptTerms,
      limit: config.lexicalLimit,
      access,
    })
  } catch (error) {
    console.error('[post-idea-suggestion] lexical search error', error)
    lexicalPosts = []
  }

  if (vectorCandidates.length === 0 && lexicalPosts.length === 0) {
    return {
      structured,
      queryText,
      keywordOptions,
      selectedKeywords,
      needsKeywordSelection: false,
      weakMatch: false,
      results: [],
      analysis: null,
      searchMode,
      debug: {
        originalInput,
        queryText,
        keywordOptions: keywordOptions.map((option) => option.value),
        selectedKeywords,
        structured: comparisonStructured,
        anchorTerms,
        conceptTerms,
        lexicalTerms,
        vectorCandidateCount: vectorCandidates.length,
        lexicalPosts: [],
        selectedStrong: [],
        selectedWeak: [],
        analysisPosts: [],
        analysisError: null,
      } as PostIdeaSuggestionDebug,
    }
  }

  const vectorMap = new Map(
    vectorCandidates.map((candidate) => [candidate.postId, candidate])
  )
  const lexicalIds = new Set(lexicalPosts.map((post) => Number(post.id)))

  // 字面命中但不在向量候選的文章，補查它們的向量距離（若有 embedding 的話）。
  const lexicalOnlyIds = [...lexicalIds].filter((id) => !vectorMap.has(id))
  let lexicalDistanceMap = new Map<
    number,
    { distance: number; sourcePreview: string }
  >()
  try {
    lexicalDistanceMap = await findVectorDistancesForPosts({
      context,
      embedding,
      postIds: lexicalOnlyIds,
    })
  } catch (error) {
    console.error('[post-idea-suggestion] lexical distance lookup error', error)
  }

  // 合併兩邊的 id，補齊完整文章資料（lexicalPosts 已含完整欄位）。
  const lexicalPostsById = new Map(
    lexicalPosts.map((post) => [Number(post.id), post])
  )
  const allIds = Array.from(new Set([...vectorMap.keys(), ...lexicalIds]))
  const vectorOnlyIds = allIds.filter((id) => !lexicalPostsById.has(id))
  const fetchedPosts =
    vectorOnlyIds.length > 0
      ? ((await readIdeaPosts(context, {
          where: { id: { in: vectorOnlyIds } },
          select: POST_SELECT_FIELDS,
        }, access)) as PostResult[])
      : []
  const postsById = new Map<number, PostResult>()
  for (const post of lexicalPosts) {
    if (!isExcludedSuggestionPost(post)) {
      postsById.set(Number(post.id), post)
    }
  }
  for (const post of fetchedPosts) {
    if (!isExcludedSuggestionPost(post)) {
      postsById.set(Number(post.id), post)
    }
  }

  const matchedEntitiesFor = (post: PostResult) => {
    if (lexicalTerms.length === 0) {
      return []
    }
    const haystack = [
      post.title,
      post.subtitle ?? '',
      post.contentPreview ?? '',
      ...post.tags.map((tag) => tag.name),
    ].join(' ')
    return lexicalTerms.filter((term) => includesTerm(haystack, term))
  }

  const scored = allIds
    .map((id) => {
      const post = postsById.get(id)
      if (!post) {
        return null
      }
      const vector = vectorMap.get(id) ?? lexicalDistanceMap.get(id) ?? null
      const lexicalMatch = lexicalIds.has(id)
      return scorePost({
        post,
        sourcePreview: vector?.sourcePreview ?? '',
        distance: vector ? vector.distance : null,
        lexicalMatch,
        matchedEntities: matchedEntitiesFor(post),
        structured: comparisonStructured,
      })
    })
    .filter((result): result is NonNullable<typeof result> => Boolean(result))
    .sort((a, b) => b.score - a.score)

  const fieldText = (values: Array<string | null | undefined>) =>
    values.filter((value): value is string => Boolean(value)).join(' ')
  const coreMatchPriority = (item: ReturnType<typeof scorePost>) => {
    const post = item.post
    if (coreTerms.some((term) => includesTerm(post.title, term))) return 4
    if (
      coreTerms.some((term) => includesTerm(post.subtitle ?? '', term))
    ) {
      return 3
    }
    const tagText = fieldText(post.tags.map((tag) => tag.name))
    if (coreTerms.some((term) => includesTerm(tagText, term))) return 2
    if (
      coreTerms.some((term) => includesTerm(post.contentPreview ?? '', term))
    ) {
      return 1
    }
    return 0
  }
  const selectedKeywordHitCount = (item: ReturnType<typeof scorePost>) => {
    const post = item.post
    const text = fieldText([
      post.title,
      post.subtitle,
      post.contentPreview,
      ...post.tags.map((tag) => tag.name),
    ])
    return angleTerms.filter((term) => includesTerm(text, term)).length
  }
  const matchedCoreTerms = (item: ReturnType<typeof scorePost>) => {
    const post = item.post
    const text = fieldText([
      post.title,
      post.subtitle,
      post.contentPreview,
      ...post.tags.map((tag) => tag.name),
    ])
    return coreTerms.filter((term) => includesTerm(text, term))
  }
  const distanceForSort = (item: ReturnType<typeof scorePost>) =>
    item.distance ?? Number.POSITIVE_INFINITY
  const ranked = [...scored].sort((a, b) => {
    const coreDifference = coreMatchPriority(b) - coreMatchPriority(a)
    if (coreDifference !== 0) return coreDifference
    const keywordDifference =
      selectedKeywordHitCount(b) - selectedKeywordHitCount(a)
    if (keywordDifference !== 0) return keywordDifference
    const distanceDifference = distanceForSort(a) - distanceForSort(b)
    if (distanceDifference !== 0) return distanceDifference
    return b.score - a.score
  })
  const isRankedMatch = (item: ReturnType<typeof scorePost>) => {
    if (coreTerms.length > 0) {
      // 第一個核心詞是必要主體；若有其他核心詞，再至少命中其中一個。
      // 例如「光電板 AND（退役 OR 回收）」不能由「退役＋回收」取代主體。
      const matches = matchedCoreTerms(item)
      const [primaryCoreTerm, ...secondaryCoreTerms] = coreTerms
      return (
        matches.includes(primaryCoreTerm) &&
        (secondaryCoreTerms.length === 0 ||
          secondaryCoreTerms.some((term) => matches.includes(term)))
      )
    }
    const keywordHits = selectedKeywordHitCount(item)
    const requiredKeywordHits = Math.max(2, Math.ceil(angleTerms.length / 2))
    return (
      keywordHits >= requiredKeywordHits &&
      item.distance !== null &&
      item.distance <= config.strongDistance
    )
  }
  const rankedMatches = ranked.filter(isRankedMatch)
  // 不因為高證據文章不足而放寬條件補足固定篇數；資料庫沒有足夠貼題文章
  // 時，保留實際通過核心詞與勾選詞條件的結果即可。
  const selectedStrong = rankedMatches.slice(0, config.maxResults)
  const selectedWeak: ReturnType<typeof scorePost>[] = []
  const weakMatch = selectedStrong.length === 0

  const toResult = (
    result: ReturnType<typeof scorePost>,
    tier: 'strong' | 'weak'
  ) => ({
    post: {
      id: String(result.post.id),
      title: result.post.title,
      subtitle: result.post.subtitle,
      state: result.post.state,
      publishTime: result.post.publishTime.toISOString(),
      contentPreview: result.post.contentPreview,
      section: result.post.section,
      categories: result.post.categories,
      tags: result.post.tags,
    },
    sourcePreview: result.sourcePreview,
    distance: result.distance,
    similarity: result.similarity,
    score: result.score,
    relevanceTier: tier,
    lexicalMatch: result.lexicalMatch,
    matchedEntities: result.matchedEntities,
    matchedKeywords: result.matchedKeywords,
    matchedHints: result.matchedHints,
  })

  const results = [
    ...selectedStrong.map((item) => toResult(item, 'strong')),
    ...selectedWeak.map((item) => toResult(item, 'weak')),
  ]

  // 完整分析：優先讀命中主題錨點的文章，再補向量接近與高分文章。
  const analysisSource = selectAnalysisPosts({
    selectedStrong,
    scored: ranked,
    anchorTerms,
  })
  let analysis: PostIdeaCoverageAnalysis | null = null
  let analysisError: string | null = null
  try {
    analysis = await withTimeout(
      callGeminiForCoverageAnalysis({
        originalInput,
        structured: comparisonStructured,
        posts: analysisSource.map((item) => ({
          post: item.post,
          sourcePreview: item.sourcePreview,
        })),
      }),
      COVERAGE_ANALYSIS_TIMEOUT_MS,
      'POST_IDEA_ANALYSIS_TIMEOUT'
    )
  } catch (error) {
    console.error('[post-idea-suggestion] coverage analysis error', error)
    analysisError = error instanceof Error ? error.message : String(error)
    analysis = null
  }
  const debug: PostIdeaSuggestionDebug = {
    originalInput,
    queryText,
    keywordOptions: keywordOptions.map((option) => option.value),
    selectedKeywords,
    structured,
    anchorTerms,
    conceptTerms,
    lexicalTerms,
    vectorCandidateCount: vectorCandidates.length,
    lexicalPosts: lexicalPosts.map(summarizeRawPost),
    selectedStrong: selectedStrong.map(summarizeDebugPost),
    selectedWeak: selectedWeak.map(summarizeDebugPost),
    analysisPosts: analysisSource.map(summarizeDebugPost),
    analysisError,
  }

  return {
    structured,
    queryText,
    keywordOptions,
    selectedKeywords,
    needsKeywordSelection: false,
    weakMatch,
    results,
    analysis,
    searchMode,
    debug,
  }
}
