/**
 * Real-process check of the stdio transport: the MCP SDK owns the spawn, and a
 * server is commonly installed as a script (`npx.cmd` on Windows), so every
 * configured argument must reach the server through that script unchanged.
 */

import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTransport } from '../src/transport.ts'

/** Reports its own arguments as one JSON-RPC notification, then waits for stdin to close. */
const ECHO_SERVER = `
process.stdin.resume()
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'argv', params: { argv: process.argv.slice(2) } }) + '\\n')
`

const windows = process.platform === 'win32'

describe('stdio server started through a script', () => {
  let dir: string
  let command: string

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mcp stdio args-'))
    const server = join(dir, 'server.mjs')
    await writeFile(server, ECHO_SERVER)
    command = join(dir, windows ? 'server.cmd' : 'server')
    await writeFile(command, windows
      ? `@echo off\r\n"${process.execPath}" "${server}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${server}" "$@"\n`)
    await chmod(command, 0o755)
  })

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  it.each([
    ['spaces and an empty argument', ['two words', '']],
    ['command separators', ['a&b', 'a|b', 'a;b', 'a<b>c', '(a)']],
    ['quotes', ['say "hi"', '"a & b"', 'a\\"b & c']],
    ['variable references', ['%PATH%', '!PATH!', '$HOME', '^%PATH^%']],
    ['trailing backslashes', ['C:\\dir\\', 'C:\\my dir\\']],
  ])('delivers %s unchanged', async (_label, args) => {
    const transport = createTransport({
      transport: 'stdio',
      serverName: 'argv',
      command,
      args,
      env: {},
      cwd: dir,
      toolCallTimeoutMs: 15_000,
      failOnStartupError: false,
    })
    const received = Promise.withResolvers<unknown>()
    transport.onmessage = (message) => { received.resolve(message) }
    transport.onclose = () => { received.reject(new Error('server exited before reporting its arguments')) }
    transport.onerror = (error) => { received.reject(error) }
    try {
      await transport.start()
      expect(await received.promise).toMatchObject({ method: 'argv', params: { argv: args } })
    } finally {
      await transport.close()
    }
  })
})
