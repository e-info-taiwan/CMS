/* eslint-disable @typescript-eslint/no-var-requires */
/* eslint-env jest, node */
const dns = require('dns/promises')
const https = require('https')
const { EventEmitter } = require('events')
const { fetchClientDocument } = require('./clients')

afterEach(() => jest.restoreAllMocks())

test.each([true, false])(
  'pinned DNS supports all=%s without resolving again',
  async (all) => {
    const addresses = [
      { address: '104.18.32.7', family: 4 },
      { address: '2606:4700::6812:2007', family: 6 },
    ]
    const lookup = jest.spyOn(dns, 'lookup').mockResolvedValue(addresses)
    jest.spyOn(https, 'get').mockImplementation((_url, options, respond) => {
      const req = new EventEmitter()
      req.destroy = (error) => {
        req.emit('error', error)
        req.emit('close')
      }
      const callback = jest.fn()
      options.lookup('client.example', { all }, callback)
      expect(callback.mock.calls).toEqual([
        all ? [null, addresses] : [null, addresses[0].address, 4],
      ])
      process.nextTick(() => {
        const res = new EventEmitter()
        res.statusCode = 200
        res.headers = { 'content-type': 'application/json' }
        respond(res)
        res.emit(
          'data',
          Buffer.from('{"client_id":"https://client.example/client.json"}')
        )
        res.emit('end')
        req.emit('close')
      })
      return req
    })
    await expect(
      fetchClientDocument('https://client.example/client.json')
    ).resolves.toEqual({
      client_id: 'https://client.example/client.json',
    })
    expect(lookup).toHaveBeenCalledTimes(1)
  }
)

test('mixed public/private DNS answers are rejected before opening a connection', async () => {
  jest.spyOn(dns, 'lookup').mockResolvedValue([
    { address: '104.18.32.7', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ])
  const request = jest.spyOn(https, 'get')
  await expect(
    fetchClientDocument('https://client.example/client.json')
  ).rejects.toThrow('public address')
  expect(request).not.toHaveBeenCalled()
})
