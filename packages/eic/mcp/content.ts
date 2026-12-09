import { z } from 'zod'
import type { KeystoneContext } from '@keystone-6/core/types'
import { itemId, PHOTO_FIELDS } from './editorial'
import { ToolError } from './errors'
import { escapeHtml } from './crypto'

const range = {
  offset: z.number().int().min(0),
  length: z.number().int().min(1),
}
export const safeContentUrl = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value)
      return (
        /^https?:$/.test(url.protocol) &&
        !url.username &&
        !url.password &&
        !/[<>"'`\\]/.test(value) &&
        [...value].every(
          (char) => char.charCodeAt(0) > 32 && char.charCodeAt(0) !== 127
        )
      )
    } catch {
      return false
    }
  }, 'An absolute HTTP(S) URL without credentials is required')
const formatting = {
  styles: z
    .array(
      z
        .object({
          ...range,
          style: z.enum(['BOLD', 'ITALIC', 'UNDERLINE', 'SUB', 'SUP']),
        })
        .strict()
    )
    .max(200)
    .optional(),
  links: z
    .array(z.object({ ...range, url: safeContentUrl }).strict())
    .max(100)
    .optional(),
  annotations: z
    .array(z.object({ ...range, text: z.string().min(1).max(4000) }).strict())
    .max(30)
    .optional(),
}
function validRanges(
  block: { text: string } & {
    styles?: Array<{ offset: number; length: number }>
    links?: Array<{ offset: number; length: number }>
    annotations?: Array<{ offset: number; length: number }>
  }
) {
  const boundary = (n: number) =>
    n === 0 ||
    n === block.text.length ||
    !(
      block.text.charCodeAt(n) >= 0xdc00 &&
      block.text.charCodeAt(n) <= 0xdfff &&
      block.text.charCodeAt(n - 1) >= 0xd800 &&
      block.text.charCodeAt(n - 1) <= 0xdbff
    )
  const entities = [...(block.links || []), ...(block.annotations || [])].sort(
    (a, b) => a.offset - b.offset
  )
  return (
    [...(block.styles || []), ...entities].every(
      (r) =>
        r.offset + r.length <= block.text.length &&
        boundary(r.offset) &&
        boundary(r.offset + r.length)
    ) &&
    entities.every(
      (r, i) =>
        !i || r.offset >= entities[i - 1].offset + entities[i - 1].length
    )
  )
}

export function textContent(text: string) {
  return {
    blocks: text.split('\n').map((line, index) => ({
      key: index.toString(36),
      type: 'unstyled',
      text: line,
      depth: 0,
      inlineStyleRanges: [],
      entityRanges: [],
      data: {},
    })),
    entityMap: {},
  }
}

export const contentBlocks = z
  .array(
    z.discriminatedUnion('type', [
      z
        .object({
          type: z.literal('paragraph'),
          text: z.string().max(50000),
          ...formatting,
        })
        .strict(),
      z
        .object({
          type: z.literal('heading'),
          text: z.string().max(1000),
          level: z.enum(['2', '3', '4']),
          ...formatting,
        })
        .strict(),
      z
        .object({
          type: z.literal('quote'),
          text: z.string().max(4000),
          ...formatting,
        })
        .strict(),
      z
        .object({
          type: z.literal('list_item'),
          text: z.string().max(4000),
          ordered: z.boolean().default(false),
          ...formatting,
        })
        .strict(),
      z
        .object({
          type: z.literal('image'),
          photoId: itemId,
          caption: z.string().max(2000).default(''),
          alignment: z.enum(['left', 'center', 'right']).default('center'),
        })
        .strict(),
    ])
  )
  .max(500)
  .refine(
    (blocks) =>
      blocks.reduce(
        (sum, block) => sum + ('text' in block ? block.text.length : 0),
        0
      ) <= 50000 &&
      blocks.filter((block) => block.type === 'image').length <= 50 &&
      blocks.every((block) => !('text' in block) || validRanges(block)) &&
      blocks.reduce(
        (sum, block) =>
          sum +
          ('annotations' in block
            ? (block.annotations || []).reduce(
                (n, note) => n + note.text.length,
                0
              )
            : 0),
        0
      ) <= 50000
  )

export async function richContent(
  context: KeystoneContext,
  input: z.infer<typeof contentBlocks>
) {
  const ids = [
    ...new Set(
      input.flatMap((block) => (block.type === 'image' ? [block.photoId] : []))
    ),
  ]
  const photos = ids.length
    ? await context.query.Photo.findMany({
        where: { id: { in: ids } },
        take: ids.length,
        query: PHOTO_FIELDS,
      })
    : []
  if (photos.length !== ids.length || photos.some((photo) => !photo.imageFile))
    throw new ToolError('RELATED_ITEM_NOT_FOUND')
  const entityMap: Record<string, unknown> = {}
  let nextEntity = input.length
  const blocks = input.map((block, index) => {
    const base = {
      key: index.toString(36),
      depth: 0,
      inlineStyleRanges: [],
      data: {},
    }
    if (block.type === 'image') {
      const photo = photos.find((photo) => photo.id === block.photoId)
      if (!photo) throw new ToolError('RELATED_ITEM_NOT_FOUND')
      // Same image entity shape as the CMS readr editor. URLs and image metadata
      // are read from Photo, never accepted from caller-supplied HTML/JSON.
      entityMap[index] = {
        type: 'image',
        mutability: 'IMMUTABLE',
        data: {
          id: photo.id,
          name: photo.name,
          imageFile: photo.imageFile,
          resized: photo.resized,
          resizedWebp: photo.resizedWebp,
          desc: block.caption,
          captionRichText: textContent(block.caption),
          url: '',
          alignment: block.alignment,
        },
      }
      return {
        ...base,
        type: 'atomic',
        text: ' ',
        entityRanges: [{ offset: 0, length: 1, key: index }],
      }
    }
    const type =
      block.type === 'heading'
        ? `header-${{ '2': 'two', '3': 'three', '4': 'four' }[block.level]}`
        : block.type === 'quote'
        ? 'blockquote'
        : block.type === 'list_item'
        ? block.ordered
          ? 'ordered-list-item'
          : 'unordered-list-item'
        : 'unstyled'
    const entityRanges = [
      ...(block.links || []).map(({ offset, length, url }) => {
        const key = nextEntity++
        entityMap[key] = { type: 'LINK', mutability: 'MUTABLE', data: { url } }
        return { offset, length, key }
      }),
      ...(block.annotations || []).map(({ offset, length, text }) => {
        const key = nextEntity++
        const bodyHTML = text
          .split('\n')
          .map((line) => `<p>${escapeHtml(line)}</p>`)
          .join('')
        entityMap[key] = {
          type: 'ANNOTATION',
          mutability: 'MUTABLE',
          data: {
            rawContentState: textContent(text),
            bodyHTML,
            bodyEscapedHTML: escapeHtml(bodyHTML),
          },
        }
        return { offset, length, key }
      }),
    ].sort((a, b) => a.offset - b.offset)
    return {
      ...base,
      type,
      text: block.text,
      inlineStyleRanges: block.styles || [],
      entityRanges,
    }
  })
  if (!blocks.length)
    blocks.push({
      key: '0',
      depth: 0,
      inlineStyleRanges: [],
      data: {},
      type: 'unstyled',
      text: '',
      entityRanges: [],
    })
  // Atomic-only and adjacent images need editable cursor positions in DraftJS.
  const padded: typeof blocks = []
  const empty = () => ({
    ...textContent('').blocks[0],
    key: `p${padded.length.toString(36)}`,
  })
  for (const block of blocks) {
    if (
      block.type === 'atomic' &&
      (!padded.length || padded[padded.length - 1].type === 'atomic')
    )
      padded.push(empty())
    padded.push(block)
  }
  if (padded[padded.length - 1].type === 'atomic') padded.push(empty())
  return { blocks: padded, entityMap }
}
