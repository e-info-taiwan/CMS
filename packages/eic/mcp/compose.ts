import type { ImportedDoc } from '../services/docs-import'
import { z } from 'zod'
import { readDrive } from '../services/drive-reader'
import { articleText } from './assistant-model'
import { equal, hash, randomToken, sign } from './crypto'
import { photoUpload, itemId } from './editorial'
import { ToolError } from './errors'

const key = z.string().regex(/^[\w-]{1,200}$/)
const ref = z.object({ id: key, resourceKey: key.optional() }).strict()
type Ref = z.infer<typeof ref>
const planSchema = z
  .object({
    doc: ref,
    photo: ref.optional(),
    article: articleText,
    docDigest: z.string(),
    digest: z.string(),
    nonce: key,
    expires: z.number(),
  })
  .strict()
const ticket = z.object({ plan: planSchema, mac: key }).strict()
const base = z.object({ postId: itemId.optional() }).strict()
export const composeRequest = base.extend({
  action: z.literal('compose'),
  instruction: z.string().trim().min(1).max(3000),
  ticket: ticket.optional(),
})
export const createRequest = base.extend({
  action: z.literal('create'),
  ticket,
})
type Input = z.infer<typeof composeRequest> | z.infer<typeof createRequest>

export function sources(
  message: string,
  previous?: z.infer<typeof planSchema>
) {
  let doc: Ref | undefined, photo: Ref | undefined
  // Only extract IDs. No supplied URL is fetched, even after a redirect.
  const instruction = message.replace(
    /https?:\/\/[^\s\u3000-\u9fff，。！？；：（）【】<>()[\]"']+/gi,
    (raw) => {
      const invalid = new ToolError('INVALID_LINK')
      let url
      try {
        url = new URL(raw)
      } catch {
        throw invalid
      }
      if (url.protocol !== 'https:' || url.username || url.password || url.port)
        throw invalid
      const document =
        url.hostname === 'docs.google.com' &&
        url.pathname.match(/^\/document\/(?:u\/\d+\/)?d\/([\w-]+)(?:\/|$)/)
      const image =
        url.hostname === 'drive.google.com' &&
        (url.pathname.match(/^\/file\/(?:u\/\d+\/)?d\/([\w-]+)(?:\/|$)/)?.[1] ||
          (url.pathname === '/open' && url.searchParams.get('id')))
      const found = ref.safeParse({
        id: document ? document[1] : image,
        resourceKey: url.searchParams.get('resourcekey') || undefined,
      })
      if (!found.success) throw invalid
      if (document) {
        if (doc) throw invalid
        doc = found.data
        return '【文件】'
      }
      if (photo) throw invalid
      photo = found.data
      return '【首圖】'
    }
  )
  const source = doc || previous?.doc
  if (!source) throw new ToolError('DOC_REQUIRED')
  return {
    doc: source,
    photo: photo || previous?.photo,
    instruction,
    newDoc: !!doc,
  }
}

async function loadPhoto(token: string, photo: Ref) {
  const file = await readDrive(token, { op: 'read', ...photo })
  if (!('image' in file) || !file.image) throw new ToolError('INVALID_IMAGE')
  const [prefix, base64] = file.image.split(',')
  const mimeType = prefix.slice(5, -7)
  const upload = {
    base64,
    mimeType,
    filename: 'hero.' + mimeType.slice(6),
    name: file.item.name.slice(0, 500),
  }
  photoUpload(upload)
  return { upload, image: file.image }
}

export async function compose(
  input: Input,
  secret: string,
  userId: string,
  access: {
    token: () => Promise<string | null>
    connect: () => Promise<{ url: string }>
    available: (name: string) => boolean
    run: (name: string, args: unknown) => Promise<Record<string, unknown>>
    save: (
      article: z.infer<typeof articleText>,
      nonce: string,
      imported: ImportedDoc,
      upload?: Awaited<ReturnType<typeof loadPhoto>>['upload']
    ) => Promise<unknown>
  }
) {
  const mac = (plan: z.infer<typeof planSchema>) =>
    sign(secret, JSON.stringify(['compose-v1', userId, input.postId, plan]))
  const previous = input.ticket?.plan
  if (
    input.ticket &&
    (!equal(input.ticket.mac, mac(input.ticket.plan)) ||
      input.ticket.plan.expires <= Date.now())
  )
    throw new ToolError('INVALID_CONFIRMATION')
  const links =
    input.action === 'compose'
      ? sources(input.instruction, previous)
      : input.ticket.plan
  const { doc, photo } = links
  if (
    !access.available('create_post_draft') ||
    (photo && !access.available('upload_photo'))
  )
    throw new ToolError('FEATURE_DISABLED')
  const token = await access.token()
  if (!token) return { authorizationUrl: (await access.connect()).url }
  const readSources = async () => {
    const file = await readDrive(token, { op: 'read', ...doc }, true)
    if (
      !file.imported ||
      file.item?.kind !== 'doc' ||
      (!file.text.trim() && !file.imported.uploads.length)
    )
      throw new ToolError('DOC_REQUIRED')
    if (file.truncated || file.text.length > 50000)
      throw new ToolError('DOC_LONG')
    if (file.imported.uploads.length && !access.available('upload_photo'))
      throw new ToolError('FEATURE_DISABLED')
    const hero = photo ? await loadPhoto(token, photo) : undefined
    return {
      name: file.item.name,
      text: file.text.trim() || '（圖片稿）',
      hero,
      imported: file.imported,
    }
  }
  const loaded = await readSources().catch((error) => {
    if (error instanceof ToolError && error.code === 'DRIVE_CONNECT')
      return null
    throw error
  })
  if (!loaded) return { authorizationUrl: (await access.connect()).url }
  const { hero, name, text, imported } = loaded
  const docDigest = hash(
    JSON.stringify([
      name,
      text,
      imported.blocks,
      imported.uploads.map((u) => [u.name, u.mimeType, hash(u.base64)]),
    ])
  )
  const digest = hash(JSON.stringify([docDigest, hero?.upload]))
  if (input.action === 'create') {
    const plan = input.ticket.plan
    if (plan.digest !== digest) throw new ToolError('SOURCE_CHANGED')
    return access.save(plan.article, plan.nonce, imported, hero?.upload)
  }
  if (!('instruction' in links)) throw new ToolError('INVALID_ARGUMENTS')
  const original = {
    title: name,
    briefText: '',
    contentText: text.trim(),
  }
  const revision = previous && !links.newDoc
  if (
    revision &&
    (previous.docDigest !== docDigest ||
      (previous.photo?.id === photo?.id && previous.digest !== digest))
  )
    throw new ToolError('SOURCE_CHANGED')
  let article = revision ? previous.article : original
  const ai = text !== '（圖片稿）' && access.available('compose_article')
  if (ai)
    article = articleText.parse(
      await access.run('compose_article', {
        instruction:
          links.instruction.slice(0, 2950) +
          '（只編輯標題和前言，保留原始文件內文）',
        article,
      })
    )
  else if (revision && !links.instruction.includes('【首圖】'))
    throw new ToolError('FEATURE_DISABLED')
  // The model must never replace source blocks or choose image IDs.
  article.contentText = original.contentText
  await access.run('preview_post_draft', {
    title: article.title,
    briefText: article.briefText,
    contentBlocks: imported.blocks.filter((b) => b.type !== 'image'),
  })
  const plan = planSchema.parse({
    doc,
    photo,
    article,
    docDigest,
    digest,
    nonce: previous?.nonce || randomToken(),
    expires: Date.now() + 600000,
  })
  return {
    ticket: { plan, mac: mac(plan) },
    source: name,
    blocks: imported.blocks,
    images: imported.uploads.map(
      (u) => 'data:' + u.mimeType + ';base64,' + u.base64
    ),
    warnings: imported.warnings,
    image: hero?.image,
    imageName: hero?.upload.name,
    ai,
  }
}
