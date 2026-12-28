/* eslint-env jest, node */
/* eslint-disable @typescript-eslint/no-var-requires */
const { driveQuery, readDrive } = require('../services/drive-reader')
const fetchBefore = global.fetch
const read = { op: 'read', id: 'example' }
const file = {
  id: 'example',
  name: '報告',
  mimeType: 'application/vnd.google-apps.document',
}
const mock = (value, status = 200) =>
  global.fetch.mockResolvedValueOnce(
    new Response(JSON.stringify(value), { status })
  )
beforeEach(() => {
  global.fetch = jest.fn()
})
afterEach(() => {
  global.fetch = fetchBefore
})
test('lists only Google Drive files with escaped names and a fixed API origin', async () => {
  mock({ files: [file], nextPageToken: 'next' })
  const result = await readDrive(
    'personal',
    driveQuery.parse({ op: 'list', q: "A'B", parent: 'folder' })
  )
  expect(result).toMatchObject({
    items: [{ id: 'example', kind: 'doc' }],
    next: 'next',
  })
  const [url, options] = fetch.mock.calls[0]
  expect(new URL(url).origin).toBe('https://www.googleapis.com')
  expect(new URL(url).searchParams.get('q')).toBe(
    "trashed = false and name contains 'A\\'B' and 'folder' in parents"
  )
  expect(options).toMatchObject({
    headers: { Authorization: 'Bearer personal' },
    redirect: 'error',
  })
  expect(driveQuery.safeParse({ op: 'read', id: '../other' }).success).toBe(
    false
  )
  expect(driveQuery.safeParse({ ...read, token: 'other' }).success).toBe(false)
})
test('renders only text from Docs tabs and table cells', async () => {
  const paragraph = {
    paragraph: { elements: [{ textRun: { content: '測試' } }] },
  }
  mock(file)
  mock({
    tabs: [
      {
        title: '頁一',
        documentTab: { body: { content: [paragraph] } },
        childTabs: [
          {
            title: '頁二',
            documentTab: {
              body: {
                content: [
                  {
                    table: {
                      tableRows: [{ tableCells: [{ content: [paragraph] }] }],
                    },
                  },
                ],
              },
            },
          },
        ],
      },
    ],
  })
  const result = await readDrive('personal', read)
  expect(result.text).toMatch(/頁一\s+測試\s+頁二\s+測試/)
  expect(fetch.mock.calls[1][0]).toContain('includeTabsContent=true')
})
test('reads a bounded A1 range by numeric sheet ID, with quoted sheet names', async () => {
  const prepare = () => {
    mock({ ...file, mimeType: 'application/vnd.google-apps.spreadsheet' })
    mock({
      sheets: [
        {
          properties: {
            sheetId: 0,
            title: "A'B",
            gridProperties: { rowCount: 500, columnCount: 200 },
          },
        },
      ],
    })
  }
  prepare()
  mock({ values: [['01', '12%']] })
  const params = { ...read, sheetId: 0, range: 'B3:C4' }
  const result = await readDrive('personal', params)
  expect(result.rows).toEqual([['01', '12%']])
  expect(decodeURIComponent(fetch.mock.calls[2][0])).toContain(
    "'A''B'!B3:C4?valueRenderOption=FORMATTED_VALUE"
  )
  prepare()
  await expect(
    readDrive('personal', { ...params, range: 'A1:AA100' })
  ).rejects.toThrow('DRIVE_RANGE')
  expect(fetch).toHaveBeenCalledTimes(5)
})
test('does not read restricted downloads or forward upstream details', async () => {
  mock({ ...file, capabilities: { canDownload: false } })
  expect(await readDrive('personal', read)).toMatchObject({ external: true })
  expect(fetch).toHaveBeenCalledTimes(1)
  mock({ error: 'private' }, 403)
  await expect(readDrive('personal', read)).rejects.toThrow('DRIVE_DENIED')
  mock({}, 401)
  await expect(readDrive('personal', read)).rejects.toThrow('DRIVE_CONNECT')
})

test('previews only allowlisted raster images and leaves other formats in Drive', async () => {
  mock({ ...file, mimeType: 'image/png' })
  global.fetch.mockResolvedValueOnce(new Response(Uint8Array.of(1, 2, 3)))
  expect((await readDrive('personal', read)).image).toBe(
    'data:image/png;base64,AQID'
  )
  mock({ ...file, mimeType: 'image/svg+xml' })
  expect((await readDrive('personal', read)).external).toBe(true)
  expect(fetch).toHaveBeenCalledTimes(3)
})
