/** The supervisor process as systemd starts it, with recording `systemctl` and `systemd-notify` programs. */
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, resolveExampleLaunch } from '@arx-ai/arx-loader-smoke'

const launch = resolveExampleLaunch({
  srcBin: fileURLToPath(new URL('../src/supervisor-bin.ts', import.meta.url)),
  libBin: fileURLToPath(new URL('../lib/types/supervisor-bin.js', import.meta.url)),
  tsconfigPath: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)),
})
const SECRET = 'fixture-credential-'.padEnd(40, 'x')
let root: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'arx-sup-bin-')))
  await mkdir(join(root, 'bin')); await writeFile(join(root, 'log'), '')
  for (const name of ['systemctl', 'systemd-notify']) {
    await writeFile(join(root, 'bin', name), `#!/bin/sh\necho "${name} $*" >> '${root}/log'\n`)
    await chmod(join(root, 'bin', name), 0o755)
  }
})
afterEach(() => rm(root, { recursive: true, force: true }))

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  server.close(); await once(server, 'close')
  return port
}
async function start(config: string) {
  await writeFile(join(root, 'supervisor.json'), config)
  const socket = join(root, 'relay.sock'), listener = createServer().listen(socket + '.new')
  await once(listener, 'listening')
  const { fd } = (listener as unknown as { _handle: { fd: number } })._handle
  const child = spawn(launch.command, [...launch.args, join(root, 'supervisor.json')], { stdio: ['ignore', 'ignore', 'pipe', fd],
    env: { ...launch.env, PATH: join(root, 'bin') + delimiter + String(process.env.PATH), HOME: root, NOTIFY_SOCKET: 'recorded', WATCHDOG_USEC: '300000' } })
  // Closing the listener removes the path it was bound to; the child owns the socket from here on.
  await rename(socket + '.new', socket)
  listener.close()
  return { child, exited: once(child, 'exit'), stderr: text(child.stderr!) }
}
const status = async (request: ClientRequest): Promise<number | undefined> => {
  request.end()
  return (await once(request, 'response') as [IncomingMessage])[0].resume().statusCode
}
const log = async () => (await readFile(join(root, 'log'), 'utf8')).trim().split('\n')

// systemd exists on Linux only, and Windows cannot inherit a listening descriptor.
describe.skipIf(process.platform === 'win32')('arx-web-auth-supervisor process', () => {
  it('stops leftovers before it reports ready, serves both listeners, keeps the watchdog fed and stops on SIGTERM', async () => {
    const port = await freePort(), key = join(root, 'key.pem'), cert = join(root, 'cert.pem')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost'],
      { stdio: 'ignore' })
    const ca = await readFile(cert, 'utf8')
    const process = await start(JSON.stringify({ listen: { host: '127.0.0.1', port }, tls: { cert: ca, key: await readFile(key, 'utf8') },
      systemd: { commandTimeoutMs: 10_000, socketDirectory: root, controlGroup: join(root, 'slice') },
      supervisor: { credential: SECRET, controlOrigin: 'http://127.0.0.1:9', relaySocket: '/run/arx-relay.sock', maxWorkers: 1, startTimeoutMs: 1000,
        probeTimeoutMs: 1000, idleWorkerMs: 1000, defaultModel: { provider: 'main', model: 'small' },
        models: { requestsPerHour: 1, concurrentRequests: 1, maxRequestBytes: 1024, providers: { main: { baseURL: 'https://model.invalid',
          headers: { authorization: SECRET }, profile: { api: 'openai-completions', models: [{ id: 'small' }] } } } },
        history: { requestTimeoutMs: 1000, maxResponseBytes: 1024, rawPageBytes: 64 } } }))
    await vi.waitFor(async () => { expect(await log()).toContain('systemd-notify WATCHDOG=1') }, { timeout: LOADER_SMOKE_TEST_TIMEOUT_MS / 2 })
    const stop = 'systemctl --no-ask-password stop arx-worker@*.socket arx-worker@*.service'
    expect((await log()).slice(0, 2)).toEqual([stop, 'systemd-notify --ready'])
    expect(await status(httpsRequest({ host: 'localhost', port, path: '/api/x', ca, lookup: (_host, options, done) => {
      if (options.all === true) done(null, [{ address: '127.0.0.1', family: 4 }]); else done(null, '127.0.0.1', 4)
    } }))).toBe(401)
    expect(await status(httpRequest({ socketPath: join(root, 'relay.sock'), method: 'POST', path: '/_arx/model/main/chat/completions' }))).toBe(401)
    process.child.kill('SIGTERM')
    expect(await process.exited).toEqual([0, null])
    expect((await log()).filter(line => line === stop)).toHaveLength(2)
    expect(await process.stderr).not.toContain('arx-web-auth-supervisor:')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it.each([['text that is not JSON', `{"credential":"${SECRET}"`, 'the configuration is not valid JSON'],
    ['a wrong field', JSON.stringify({ supervisor: { credential: SECRET, maxWorkers: SECRET } }), 'maxWorkers']])(
    'exits before it starts anything on %s, without the content', async (_case, config, message) => {
      const process = await start(config)
      expect(await process.exited).toEqual([1, null])
      expect(await process.stderr).toContain(message)
      expect(await process.stderr).not.toContain(SECRET)
      expect(await log()).toEqual([''])
    }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
