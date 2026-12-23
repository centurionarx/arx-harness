/** Real-process and real-HTTP checks of the limits the transport factory configures. */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { createTransport } from '../src/transport.ts'

/** Writes one notification of about `argv[1]` bytes, then waits for stdin to close. */
const LARGE_MESSAGE_SERVER = `
process.stdin.resume()
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'large', params: { data: 'x'.repeat(Number(process.argv[1])) } }) + '\\n')
`

const MIB = 1024 * 1024

describe('stdio message limit', () => {
  async function firstEvent(size: number, maxMessageBytes?: number): Promise<string> {
    const transport = createTransport({
      transport: 'stdio',
      serverName: 'large',
      command: process.execPath,
      args: ['-e', LARGE_MESSAGE_SERVER, String(size)],
      env: {},
      cwd: process.cwd(),
      ...(maxMessageBytes === undefined ? {} : { maxMessageBytes }),
      toolCallTimeoutMs: 15_000,
      failOnStartupError: false,
    })
    const event = Promise.withResolvers<string>()
    transport.onmessage = (message) => { event.resolve('method' in message ? message.method : 'other') }
    transport.onerror = (error) => { event.resolve(error.message) }
    try {
      await transport.start()
      return await event.promise
    } finally {
      await transport.close()
    }
  }

  it('accepts by default a message that exceeds the 10 MiB default of the SDK', async () => {
    expect(await firstEvent(11 * MIB)).toBe('large')
  })

  it('rejects a message above the configured limit', async () => {
    expect(await firstEvent(2 * MIB, MIB)).toMatch(/exceeded maximum size/)
  })
})

describe('Streamable HTTP redirects', () => {
  const servers: Server[] = []

  async function listen(server: Server): Promise<string> {
    servers.push(server)
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
  }

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => new Promise((resolve) => { server.close(resolve) })))
  })

  it('sends requests only to the configured origin', async () => {
    let otherOriginRequests = 0
    const other = await listen(createServer((_request, response) => {
      otherOriginRequests++
      response.writeHead(202).end()
    }))
    const configured = await listen(createServer((_request, response) => {
      response.writeHead(307, { location: other }).end()
    }))
    const transport = createTransport({
      transport: 'streamable-http',
      serverName: 'redirect',
      url: configured,
      headers: { 'x-configured': 'value' },
      toolCallTimeoutMs: 15_000,
      failOnStartupError: false,
    })
    try {
      await transport.start()
      await expect(transport.send({ jsonrpc: '2.0', method: 'ping', id: 1 })).rejects.toThrow(/not followed/)
      expect(otherOriginRequests).toBe(0)
    } finally {
      await transport.close()
    }
  })
})
