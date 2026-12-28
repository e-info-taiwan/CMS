/* eslint-env jest, node */
/* eslint-disable @typescript-eslint/no-var-requires */
const { importDocs } = require('../services/docs-import')
const { readDrive } = require('../services/drive-reader')
const { richContent } = require('./content')
const { convertFromRaw, convertToRaw } = require('draft-js')
const { customFields } = require('@mirrormedia/lilith-core')
const run = (content, textStyle) => ({ textRun: { content, textStyle } })
const para = (elements, options) => ({
  paragraph: { elements: [...elements, run('\n')], ...options },
})
const inline = { inlineObjectElement: { inlineObjectId: 'pic' } }
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64'
)
const uri = 'https://lh3.googleusercontent.com/docs/temporary-private'
const tab = (content, contentUri = uri) => ({
  title: 'Tab 1',
  documentTab: {
    body: { content },
    inlineObjects: {
      pic: {
        inlineObjectProperties: {
          embeddedObject: {
            description: '照片說明',
            title: '海岸',
            imageProperties: {
              contentUri,
              sourceUri: 'https://other.example/pic',
            },
          },
        },
      },
    },
    lists: {
      abc: {
        listProperties: {
          nestingLevels: [{ glyphSymbol: '•' }, { glyphType: 'DECIMAL' }],
        },
      },
    },
  },
})
const original = global.fetch
beforeEach(() => {
  global.fetch = jest.fn(
    async () => new Response(png, { headers: { 'content-type': 'image/png' } })
  )
})
afterEach(() => {
  global.fetch = original
})
const link = { url: 'https://example.org/台灣' }
const convert = async (blocks) =>
  richContent(
    {
      query: {
        Photo: {
          findMany: async () => [
            { id: '1', imageFile: { url: '/cms/1.png' }, name: '海岸' },
          ],
        },
      },
    },
    blocks
  )
test('Google text styles, Unicode link offsets, headings, nesting and native tables round trip through Draft and Keystone', async () => {
  const cell = { content: [para([run('來源', { link, bold: true })])] }
  const doc = await importDocs(
    [
      tab([
        ...[2, 3, 4].map((n) =>
          para([run('標題')], {
            paragraphStyle: { namedStyleType: 'HEADING_' + n },
          })
        ),
        para(
          [
            run('😀'),
            run('網址', {
              bold: true,
              italic: true,
              underline: true,
              link,
              foregroundColor: { color: { rgbColor: { red: 1 } } },
            }),
            run('2', { baselineOffset: 'SUBSCRIPT' }),
            run('3', { baselineOffset: 'SUPERSCRIPT' }),
          ],
          { paragraphStyle: { alignment: 'CENTER' } }
        ),
        para([run('甲')], { bullet: { listId: 'abc' } }),
        para([run('乙')], { bullet: { listId: 'abc', nestingLevel: 1 } }),
        {
          table: {
            tableRows: [
              { tableCells: [cell, cell] },
              { tableCells: [cell, cell] },
            ],
          },
        },
      ]),
    ],
    '測試'
  )
  const raw = await convert(doc.blocks)
  const round = convertToRaw(convertFromRaw(raw))
  expect(round.blocks.map((b) => b.type)).toEqual([
    'header-two',
    'header-three',
    'header-four',
    'unstyled',
    'unordered-list-item',
    'ordered-list-item',
    'atomic',
    'unstyled',
  ])
  expect(round.blocks[5].depth).toBe(1)
  expect(round.blocks[3].data.textAlign).toBe('center')
  expect(round.blocks[3].entityRanges[0]).toMatchObject({
    offset: 1,
    length: 2,
  })
  expect(round.blocks[3].inlineStyleRanges.map((r) => r.style)).toEqual(
    expect.arrayContaining([
      'BOLD',
      'ITALIC',
      'UNDERLINE',
      'FONT_COLOR_#ff0000',
      'SUB',
      'SUP',
    ])
  )
  const table = Object.values(round.entityMap).find((e) => e.type === 'TABLE')
  expect(table.data.tableData).toHaveLength(2)
  expect(table.data.tableData[1][1].entityMap[1].data.url).toBe(link.url)
  const api = customFields.draftConverter.convertToApiData(raw).toJS()
  expect(JSON.stringify(api)).toContain('來源')
})
test('inline images split text in place, deduplicate uploads and preserve styled caption links', async () => {
  const doc = await importDocs(
    [
      tab([
        para([run('前'), inline, run('後')]),
        para([inline]),
        para([run('圖說：'), run('出處', { italic: true, link })]),
        para([run('下一段')]),
      ]),
    ],
    '測試'
  )
  expect(global.fetch).toHaveBeenCalledTimes(1)
  expect(global.fetch.mock.calls[0][1]).toMatchObject({
    credentials: 'omit',
    redirect: 'error',
  })
  expect(global.fetch.mock.calls[0][1].headers).toBeUndefined()
  expect(JSON.stringify(doc)).not.toContain('temporary-private')
  expect(doc.uploads).toHaveLength(1)
  const raw = await convert(doc.blocks)
  expect(raw.blocks.map((b) => b.text)).toEqual([
    '前',
    ' ',
    '後',
    ' ',
    '下一段',
  ])
  expect(raw.entityMap[1].data.desc).toBe('照片說明')
  expect(raw.entityMap[3].data.desc).toBe('圖說：出處')
  const caption = raw.entityMap[3].data.captionRichText
  expect(convertFromRaw(caption).getPlainText()).toBe('圖說：出處')
  expect(caption.entityMap[1].data.url).toBe(link.url)
  expect(caption.blocks[0].inlineStyleRanges[0].style).toBe('ITALIC')
  expect(raw.entityMap[3].data.imageFile.url).toBe('/cms/1.png')
  expect(
    JSON.stringify(customFields.draftConverter.convertToApiData(raw).toJS())
  ).toContain('圖說：出處')
})
test('accepts Google Docs inline content on docs-images-rt without forwarding credentials', async () => {
  const contentUri =
    'https://docs.google.com/docs-images-rt/sample-image=w720?key=temporary'
  const doc = await importDocs([tab([para([inline])], contentUri)], '測試')
  expect(doc.uploads).toHaveLength(1)
  expect(global.fetch).toHaveBeenCalledWith(
    contentUri,
    expect.objectContaining({ redirect: 'manual', credentials: 'omit' })
  )
  expect(JSON.stringify(doc)).not.toContain('temporary')
})
const docsUri = 'https://docs.google.com/docs-images-rt/sample'
test('follows one validated Docs image redirect and preserves its caption', async () => {
  const location = 'https://lh7-rt.googleusercontent.com/image?key=private'
  global.fetch.mockResolvedValueOnce(
    new Response(null, { status: 302, headers: { location } })
  )
  const doc = await importDocs(
    [tab([para([inline]), para([run('圖說：測試')])], docsUri)],
    '測試'
  )
  expect(global.fetch).toHaveBeenCalledTimes(2)
  expect(global.fetch.mock.calls[1]).toEqual([
    location,
    expect.objectContaining({ redirect: 'error', credentials: 'omit' }),
  ])
  expect(global.fetch.mock.calls[1][1].headers).toBeUndefined()
  expect(doc.uploads[0].description).toBe('圖說：測試')
  expect(JSON.stringify(doc)).not.toContain('private')
})
test.each([
  'http://lh7-rt.googleusercontent.com/i',
  'https://lh7-rt.googleusercontent.com.evil.test/i',
  'https://127.0.0.1/i',
  'https://user@lh7-rt.googleusercontent.com/i',
  'https://lh7-rt.googleusercontent.com:8080/i',
  'https://docs.google.com/docs-images-rt/loop',
  '',
])('rejects unsafe Docs image redirect %s', async (location) => {
  global.fetch.mockResolvedValueOnce(
    new Response(null, { status: 302, headers: { location } })
  )
  await expect(
    importDocs([tab([para([inline])], docsUri)], '測試')
  ).rejects.toMatchObject({ code: 'DOC_IMAGE' })
  expect(global.fetch).toHaveBeenCalledTimes(1)
})
test.each([
  'https://docs.google.com/other/sample-image?key=temporary',
  'https://docs.google.com/docs-images-rt/',
  'https://docs.google.com.evil.test/docs-images-rt/sample-image',
  'https://docs.google.com/docs-images-rt/../redirect',
  'https://docs.google.com:8080/docs-images-rt/test',
  'http://docs.google.com/docs-images-rt/test',
  'https://googleusercontent.com.evil.test/file',
  'http://lh3.googleusercontent.com/file',
  'https://127.0.0.1/image',
  '',
])('never fetches unsafe or missing image URL %s', async (url) => {
  await expect(
    importDocs([tab([para([inline])], url)], '測試')
  ).rejects.toThrow('DOC_IMAGE')
  expect(global.fetch).not.toHaveBeenCalled()
})
test('invalid image blocks import rather than silently losing content', async () => {
  global.fetch.mockResolvedValueOnce(
    new Response('fake', { headers: { 'content-type': 'image/jpeg' } })
  )
  await expect(importDocs([tab([para([inline])])], '測試')).rejects.toThrow(
    'DOC_IMAGE'
  )
})
test('Drive browser returns no temporary object URLs and rich import fetches only permitted assets', async () => {
  const setup = () =>
    global.fetch
      .mockResolvedValueOnce(
        Response.json({
          id: 'doc',
          name: '文件',
          mimeType: 'application/vnd.google-apps.document',
        })
      )
      .mockResolvedValueOnce(Response.json({ tabs: [tab([para([inline])])] }))
  const query = { op: 'read', id: 'doc' }
  setup()
  const browse = await readDrive('user', query)
  expect(global.fetch).toHaveBeenCalledTimes(2)
  expect(browse.imported).toBeUndefined()
  expect(JSON.stringify(browse)).not.toContain('temporary-private')
  setup()
  const source = await readDrive('user', query, true)
  expect(source.imported.uploads).toHaveLength(1)
  expect(global.fetch.mock.calls[4][0]).toBe(uri)
})

test('preview shows native links, captions and data images without rendering document HTML', async () => {
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const { DocsPreview } = require('../lists/views/post/docs-preview')
  const doc = await importDocs(
    [
      tab([
        para([run('<script>')]),
        para([inline]),
        para([run('攝影：記者', { link, italic: true })]),
      ]),
    ],
    '測試'
  )
  const html = renderToStaticMarkup(
    React.createElement(DocsPreview, {
      blocks: doc.blocks,
      images: ['data:image/png;base64,' + png.toString('base64')],
    })
  )
  expect(html).toContain('&lt;script&gt;')
  expect(html).toContain('data:image/png;base64,')
  expect(html).toContain('<figcaption>')
  expect(html).toContain('攝影：記者')
  expect(html).toContain(link.url)
  expect(html).not.toContain('googleusercontent')
})

test('merged cells preserve columns, image tables expand in reading order, unsafe links become text', async () => {
  const cell = (value, style) => ({
    content: [para([run(value)])],
    tableCellStyle: style,
  })
  const table = (...rows) => ({
    table: { tableRows: rows.map((tableCells) => ({ tableCells })) },
  })
  const doc = await importDocs(
    [
      tab([
        table(
          [cell('A', { rowSpan: 2 }), cell('B', { columnSpan: 2 })],
          [cell('C'), cell('D')]
        ),
        table([{ content: [para([inline])] }, cell('後續')]),
        para([run('文字', { link: { url: 'javascript:bad' } })]),
      ]),
    ],
    '測試'
  )
  expect(doc.blocks[0].rows.map((row) => row.map((c) => c[0].text))).toEqual([
    ['A', 'B', ''],
    ['', 'C', 'D'],
  ])
  expect(doc.blocks.slice(1).map((b) => b.type)).toEqual([
    'image',
    'paragraph',
    'paragraph',
  ])
  expect(JSON.stringify(doc)).not.toContain('javascript:')
  expect(doc.warnings).toHaveLength(3)
})
