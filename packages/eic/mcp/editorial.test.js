/* eslint-env jest, node */
/* eslint-disable @typescript-eslint/no-var-requires */
const path = require('path')
const { executeDraft, draftSchemas } = require('./drafts')
const { executeTool, toolVisible } = require('./tools')
const { MemoryStore, config: mcpConfig } = require('./test-helpers')
const {
  editorialSchemas,
  executeEditorialWrite,
  executeEditorialRead,
  photoUpload,
  itemVersion,
  relationshipData,
} = require('./editorial')
const { richContent, contentBlocks } = require('./content')
const identity = {
  user: { id: '1', role: 'editor' },
  clientId: 'test',
  scopes: ['cms:read', 'cms:write'],
}
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
const upload = {
  name: '河川照片',
  filename: 'river.png',
  mimeType: 'image/png',
  base64: png,
  idempotencyKey: 'upload-request-0001',
}

function fixture() {
  const rows = {},
    records = new Map(),
    context = {
      query: {},
      db: {},
      prisma: {
        $queryRawUnsafe: jest.fn(async (sql, key) =>
          sql.includes('FROM "McpRecord"') && records.has(key)
            ? [structuredClone(records.get(key))]
            : []
        ),
        $executeRawUnsafe: jest.fn(
          async (_sql, key, kind, payload, expiresAt) => {
            records.set(key, {
              key,
              kind,
              payload: JSON.parse(payload),
              expiresAt,
            })
            return 1
          }
        ),
      },
    }
  for (const kind of [
    'Photo',
    'Tag',
    'Section',
    'Category',
    'Classify',
    'Author',
    'Location',
    'Topic',
    'Post',
  ]) {
    rows[kind] = new Map()
    context.query[kind] = {
      findOne: jest.fn(async ({ where }) => rows[kind].get(where.id) || null),
      findMany: jest.fn(async ({ where = {}, take }) => {
        const ids = where.id?.in
        return [...rows[kind].values()]
          .filter((row) => !ids || ids.includes(row.id))
          .slice(0, take)
      }),
    }
    context.db[kind] = {
      createOne: jest.fn(async ({ data }) => {
        const id = String(rows[kind].size + 1)
        const value = { ...data, id, updatedAt: '2026-11-23T00:00:00.000Z' }
        if (kind === 'Photo') {
          const file = await data.imageFile.upload.promise
          const chunks = []
          for await (const chunk of file.createReadStream()) chunks.push(chunk)
          expect(Buffer.concat(chunks).toString('base64')).toBe(png)
          value.imageFile = {
            id: 'file-1',
            url: '/images/1.png',
            width: 1,
            height: 1,
            extension: 'png',
          }
        }
        rows[kind].set(id, value)
        return value
      }),
      updateOne: jest.fn(async ({ where, data }) => {
        const value = {
          ...rows[kind].get(where.id),
          ...data,
          updatedAt: '2026-11-23T00:00:01.000Z',
        }
        rows[kind].set(where.id, value)
        return value
      }),
    }
  }
  return {
    context,
    rows,
    records,
    runner: async (_identity, action) => action(context),
  }
}

test('photo upload writes actual bytes through Keystone API, replays and rejects a changed retry', async () => {
  const f = fixture()
  const result = await executeEditorialWrite(
    'upload_photo',
    upload,
    identity,
    f.runner
  )
  expect(result).toMatchObject({
    id: '1',
    name: upload.name,
    imageFile: { width: 1 },
    replayed: false,
  })
  expect(
    await executeEditorialWrite('upload_photo', upload, identity, f.runner)
  ).toEqual({ ...result, replayed: true })
  expect(f.context.db.Photo.createOne).toHaveBeenCalledTimes(1)
  await expect(
    executeEditorialWrite(
      'upload_photo',
      { ...upload, name: 'different' },
      identity,
      f.runner
    )
  ).rejects.toThrow('IDEMPOTENCY_CONFLICT')
})

test('upload validates binary type, dimensions, MIME, filename, base64 and size', () => {
  expect(photoUpload(upload).promise).toBeInstanceOf(Promise)
  for (const patch of [
    { mimeType: 'image/jpeg' },
    { filename: 'wrong.jpg' },
    { base64: 'abcd' },
    { base64: `data:image/png;base64,${png}` },
    { base64: '<svg/>' },
  ]) {
    expect(() => photoUpload({ ...upload, ...patch })).toThrow('INVALID_IMAGE')
  }
  const huge = Buffer.from(png, 'base64')
  huge.writeUInt32BE(20000, 16)
  expect(() =>
    photoUpload({ ...upload, base64: huge.toString('base64') })
  ).toThrow('INVALID_IMAGE')
  for (const patch of [
    { filename: '../../photo.png' },
    { filename: 'photo\u0000.png' },
    { filename: 'photo.svg' },
    { base64: 'A'.repeat(7 * 1024 * 1024) },
  ]) {
    expect(
      editorialSchemas.upload_photo.safeParse({ ...upload, ...patch }).success
    ).toBe(false)
  }
})

test.each(['tag', 'section', 'category', 'classify', 'author', 'location'])(
  '%s creation and versioned update use fixed list APIs and preserve omitted fields',
  async (kind) => {
    const f = fixture(),
      user = { ...identity, user: { id: '1', role: 'admin' } }
    const input = {
      name: 'Name',
      ...(['section', 'category', 'classify'].includes(kind)
        ? { slug: 'news' }
        : {}),
      idempotencyKey: 'create-item-0001',
    }
    const created = await executeEditorialWrite(
      `create_${kind}`,
      input,
      user,
      f.runner
    )
    const read = await executeEditorialRead(
      'get_editorial_item',
      { kind, id: created.id },
      f.context,
      user
    )
    expect(read.version).toBe(created.version)
    const changed = await executeEditorialWrite(
      `update_${kind}`,
      {
        id: created.id,
        expectedVersion: created.version,
        changes: { name: 'Revised' },
        idempotencyKey: 'update-item-0001',
      },
      user,
      f.runner
    )
    expect(changed.name).toBe('Revised')
    expect(changed.version).not.toBe(created.version)
    expect(changed.slug).toBe(created.slug)
    await expect(
      executeEditorialWrite(
        `update_${kind}`,
        {
          id: created.id,
          expectedVersion: created.version,
          changes: { name: 'stale' },
          idempotencyKey: 'update-item-0002',
        },
        user,
        f.runner
      )
    ).rejects.toThrow('VERSION_CONFLICT')
  }
)

test('lookup paginates and every relationship must be visible; empty and null clear only requested fields', async () => {
  const f = fixture()
  f.rows.Tag.set('1', { id: '1', name: 'one' })
  f.rows.Tag.set('2', { id: '2', name: 'two' })
  const page = await executeEditorialRead(
    'search_editorial_items',
    { kind: 'tag', pageSize: 1 },
    f.context,
    identity
  )
  expect(page).toMatchObject({ items: [{ id: '1' }], nextAfterId: '1' })
  expect(
    await relationshipData(
      f.context,
      { tagIds: ['1', '2'], heroImageId: null },
      false
    )
  ).toEqual({
    tags: { set: [{ id: '1' }, { id: '2' }] },
    heroImage: { disconnect: true },
  })
  expect(await relationshipData(f.context, { tagIds: [] }, false)).toEqual({
    tags: { set: [] },
  })
  await expect(
    relationshipData(f.context, { tagIds: ['99'] }, true)
  ).rejects.toThrow('RELATED_ITEM_NOT_FOUND')
  expect(f.context.db.Tag.updateOne).not.toHaveBeenCalled()
  await expect(
    executeEditorialRead(
      'get_editorial_item',
      { kind: 'tag', id: '99' },
      f.context,
      identity
    )
  ).rejects.toThrow('NOT_FOUND')
})

test('write scopes, disabled feature, contributor role and author management permissions are enforced before writes', async () => {
  const f = fixture(),
    runtime = {
      config: { ...mcpConfig, writeEnabled: true },
      store: new MemoryStore(),
      draftRunner: f.runner,
    }
  await expect(
    executeTool(
      'upload_photo',
      upload,
      f.context,
      { ...identity, scopes: ['cms:read'] },
      'secret',
      runtime
    )
  ).rejects.toThrow('FORBIDDEN')
  await expect(
    executeTool('upload_photo', upload, f.context, identity, 'secret', {
      ...runtime,
      config: { ...mcpConfig, writeEnabled: false },
    })
  ).rejects.toThrow('FEATURE_DISABLED')
  for (const name of Object.keys(editorialSchemas))
    expect(
      toolVisible(
        name,
        { ...identity, user: { id: '1', role: 'contributor' } },
        runtime
      )
    ).toBe(false)
  expect(toolVisible('create_author', identity, runtime)).toBe(false)
  await expect(
    executeEditorialWrite(
      'create_author',
      { name: 'A', idempotencyKey: 'create-author-0001' },
      identity,
      f.runner
    )
  ).rejects.toThrow('FORBIDDEN')
  expect(f.context.db.Photo.createOne).not.toHaveBeenCalled()
  expect(f.context.db.Author.createOne).not.toHaveBeenCalled()
})

test('structured content creates native image entities and works with the real CMS converter', async () => {
  const f = fixture()
  f.rows.Photo.set('1', {
    id: '1',
    name: 'River',
    imageFile: { url: '/images/1.png' },
    resized: { original: 'https://cms.example/images/1.png' },
  })
  const input = contentBlocks.parse([
    { type: 'heading', level: '2', text: 'Title' },
    { type: 'paragraph', text: 'Story' },
    { type: 'image', photoId: '1', caption: 'River bank' },
  ])
  const raw = await richContent(f.context, input)
  const { customFields } = require('@mirrormedia/lilith-core')
  const rendered = customFields.draftConverter.convertToApiData(raw).toJS()
  expect(JSON.stringify(rendered)).toContain('River bank')
  expect(JSON.stringify(rendered)).toContain('/images/1.png')
  expect(raw.entityMap['2'].data).toMatchObject({ id: '1', desc: 'River bank' })
  await expect(
    richContent(
      f.context,
      contentBlocks.parse([{ type: 'image', photoId: '99' }])
    )
  ).rejects.toThrow('RELATED_ITEM_NOT_FOUND')
  expect(
    draftSchemas.create_post_draft.safeParse({
      title: 'A',
      contentText: 'A',
      contentBlocks: [],
      idempotencyKey: 'create-post-0001',
    }).success
  ).toBe(false)
  expect(
    contentBlocks.safeParse([
      { type: 'image', photoId: '1', url: 'http://evil' },
    ]).success
  ).toBe(false)
})

test('draft binds images, tags, categories and bylines via existing Keystone relationship API', async () => {
  const f = fixture()
  f.rows.Photo.set('1', { id: '1', imageFile: { url: '/images/1.png' } })
  f.rows.Tag.set('1', { id: '1' })
  f.rows.Section.set('1', { id: '1' })
  f.rows.Category.set('1', { id: '1' })
  f.rows.Author.set('1', { id: '1' })
  const input = draftSchemas.create_post_draft.parse({
    title: 'Story',
    heroImageId: '1',
    tagIds: ['1'],
    sectionId: '1',
    categoryIds: ['1'],
    reporterIds: ['1'],
    briefBlocks: [
      {
        type: 'paragraph',
        text: 'Summary',
        styles: [{ offset: 0, length: 7, style: 'ITALIC' }],
      },
    ],
    citationsBlocks: [
      {
        type: 'paragraph',
        text: 'Source',
        links: [{ offset: 0, length: 6, url: 'https://example.org/source' }],
      },
    ],
    contentBlocks: [{ type: 'image', photoId: '1', caption: 'caption' }],
    idempotencyKey: 'create-draft-0001',
  })
  await executeDraft('create_post_draft', input, identity, f.runner)
  expect(f.context.db.Post.createOne.mock.calls[0][0].data).toMatchObject({
    state: 'draft',
    heroImage: { connect: { id: '1' } },
    tags: { connect: [{ id: '1' }] },
    categories: { connect: [{ id: '1' }] },
    reporters: { connect: [{ id: '1' }] },
    brief: {
      blocks: [
        expect.objectContaining({
          inlineStyleRanges: [{ offset: 0, length: 7, style: 'ITALIC' }],
        }),
      ],
    },
    citations: {
      entityMap: expect.objectContaining({
        1: expect.objectContaining({
          type: 'LINK',
          data: { url: 'https://example.org/source' },
        }),
      }),
    },
    content: { entityMap: { 0: { data: { id: '1', desc: 'caption' } } } },
  })
  await expect(
    executeDraft(
      'create_post_draft',
      input,
      { ...identity, user: { id: '1', role: 'contributor' } },
      f.runner
    )
  ).rejects.toThrow('FORBIDDEN')
})

test('actual Keystone image resolver writes and reads an uploaded file through the transactional facade', () => {
  // Keystone dynamically imports ESM file-type. Run this integration fixture in
  // Node rather than Jest's CJS VM; keep the rest of the mocked service suite CJS.
  const { buildSync } = require('esbuild')
  const { execFileSync } = require('child_process')
  const compiled = buildSync({
    entryPoints: [path.join(__dirname, 'image-upload-fixture.js')],
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'cjs',
    write: false,
  })
  const output = execFileSync(
    process.execPath,
    ['-e', compiled.outputFiles[0].text],
    { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 15000 }
  )
  expect(output).toContain('IMAGE_UPLOAD_OK')
})

test('item versions change for metadata and relationships', () => {
  expect(itemVersion({ id: '1', section: { id: '1' } })).not.toBe(
    itemVersion({ id: '1', section: { id: '2' } })
  )
})

test('editorial selections and draft relation snapshots validate against the generated CMS GraphQL schema', async () => {
  const { buildSchema, parse, validate } = require('graphql')
  const { readFileSync } = require('fs')
  const {
    POST_VERSION_FIELDS,
    POST_RELATION_VERSION_FIELDS,
  } = require('./drafts')
  const schema = buildSchema(
    readFileSync(path.join(__dirname, '../schema.graphql'), 'utf8')
  )
  const f = fixture()
  for (const [kind, list] of Object.entries({
    photo: 'Photo',
    tag: 'Tag',
    section: 'Section',
    category: 'Category',
    classify: 'Classify',
    author: 'Author',
    location: 'Location',
    topic: 'Topic',
  })) {
    f.rows[list].set('1', { id: '1' })
    await executeEditorialRead(
      'get_editorial_item',
      { kind, id: '1' },
      f.context,
      identity
    )
    const fields = f.context.query[list].findOne.mock.calls[0][0].query
    expect(
      validate(schema, parse(`{ ${kind}(where: { id: "1" }) { ${fields} } }`))
    ).toEqual([])
  }
  expect(
    validate(
      schema,
      parse(
        `{ post(where: { id: "1" }) { ${POST_VERSION_FIELDS} ${POST_RELATION_VERSION_FIELDS} } }`
      )
    )
  ).toEqual([])
  await expect(
    executeTool('get_post', { postId: '1' }, f.context, identity, 'secret')
  ).rejects.toThrow('NOT_FOUND')
  const fields = f.context.query.Post.findMany.mock.calls[0][0].query
  expect(validate(schema, parse(`{ posts { ${fields} } }`))).toEqual([])
})
