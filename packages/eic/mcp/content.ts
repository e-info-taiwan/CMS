import { z } from 'zod'
import type { KeystoneContext } from '@keystone-6/core/types'
import { itemId, PHOTO_FIELDS } from './editorial'
import { ToolError } from './errors'

export const contentBlocks = z
  .array(
    z.discriminatedUnion('type', [
      z
        .object({ type: z.literal('paragraph'), text: z.string().max(50000) })
        .strict(),
      z
        .object({
          type: z.literal('heading'),
          text: z.string().max(1000),
          level: z.enum(['2', '3']),
        })
        .strict(),
      z
        .object({ type: z.literal('quote'), text: z.string().max(4000) })
        .strict(),
      z
        .object({
          type: z.literal('list_item'),
          text: z.string().max(4000),
          ordered: z.boolean().default(false),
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
      blocks.filter((block) => block.type === 'image').length <= 50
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
        ? `header-${block.level === '2' ? 'two' : 'three'}`
        : block.type === 'quote'
        ? 'blockquote'
        : block.type === 'list_item'
        ? block.ordered
          ? 'ordered-list-item'
          : 'unordered-list-item'
        : 'unstyled'
    return { ...base, type, text: block.text, entityRanges: [] }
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
  return { blocks, entityMap }
}
