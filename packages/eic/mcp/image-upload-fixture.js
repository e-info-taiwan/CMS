/* eslint-env node */
/* eslint-disable @typescript-eslint/no-var-requires */
// Executed in a separate Node process by editorial.test.js, never by the server.
const assert = require('assert/strict')
const fs = require('fs/promises')
const os = require('os')
const path = require('path')
const { config, list } = require('@keystone-6/core')
const { image, text } = require('@keystone-6/core/fields')
const { createDraftRunner } = require('./drafts')
const { photoUpload } = require('./editorial')

async function main() {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'eic-photo-test-'))
  let saved
  const prisma = {
    $transaction: async (action) =>
      action({
        photo: {
          create: async ({ data }) => {
            saved = { ...data, id: 'photo-id' }
            return saved
          },
          findMany: async () => (saved ? [saved] : []),
        },
      }),
  }
  const conf = config({
    db: { provider: 'postgresql', url: 'postgresql://unused' },
    storage: {
      images: {
        kind: 'local',
        type: 'image',
        storagePath: directory,
        generateUrl: (name) => `/images${name}`,
      },
    },
    lists: {
      Photo: list({
        fields: { name: text(), imageFile: image({ storage: 'images' }) },
        access: { operation: { query: () => true, create: () => true } },
      }),
    },
  })
  try {
    const runner = createDraftRunner(conf, prisma)
    await runner({ user: { id: '1', role: 'editor' } }, async (context) => {
      const result = await context.db.Photo.createOne({
        data: {
          name: 'River',
          imageFile: {
            upload: photoUpload({
              filename: 'river.png',
              mimeType: 'image/png',
              base64: png,
            }),
          },
        },
      })
      assert.equal(result.imageFile_width, 1)
      assert.equal(result.imageFile_height, 1)
      assert.equal(result.imageFile_extension, 'png')
      const files = await fs.readdir(directory)
      assert.equal(files.length, 1)
      assert.equal(
        (await fs.readFile(path.join(directory, files[0]))).toString('base64'),
        png
      )
      const photos = await context.query.Photo.findMany({
        query: 'id name imageFile { url width height }',
      })
      assert.equal(photos[0].name, 'River')
      assert.equal(photos[0].imageFile.width, 1)
      assert.equal(photos[0].imageFile.height, 1)
    })
    console.log('IMAGE_UPLOAD_OK')
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
