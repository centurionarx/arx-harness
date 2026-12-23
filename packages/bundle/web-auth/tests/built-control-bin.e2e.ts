/** The control process as systemd starts it: the first start of a deployment, a normal start and the stop. */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { get } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, resolveExampleLaunch } from '@arx-ai/arx-loader-smoke'

const launch = resolveExampleLaunch({
  srcBin: fileURLToPath(new URL('../src/control-bin.ts', import.meta.url)),
  libBin: fileURLToPath(new URL('../lib/types/control-bin.js', import.meta.url)),
  tsconfigPath: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)),
})
let root: string
let child: ChildProcess | undefined
beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 'arx-ctl-bin-'))) })
afterEach(async () => {
  child?.kill('SIGKILL')
  await rm(root, { recursive: true, force: true })
})

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  server.close(); await once(server, 'close')
  return port
}
function start(...args: string[]) {
  const started = spawn(launch.command, [...launch.args, ...args], { stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...launch.env, PATH: `${root}:${process.env.PATH}`, HOME: root, RUNTIME_DIRECTORY: join(root, 'run'), NOTIFY_SOCKET: 'recorded' } })
  child = started
  return { child: started, exited: once(started, 'exit'), stderr: text(started.stderr) }
}

// The deployment and its directories are those of Linux.
describe.skipIf(process.platform === 'win32')('arx-web-auth-control process', () => {
  it('refuses to serve before the first start, creates the deployment once, serves and stops on SIGTERM', async () => {
    for (const name of ['state', 'authority', 'volumes']) await mkdir(join(root, name), { mode: 0o700 })
    const port = await freePort(), path = join(root, 'control.json'), password = join(root, 'password')
    await writeFile(password, 'first-password-1234\n')
    await writeFile(join(root, 'systemd-notify'), `#!/bin/sh\necho "$*" > '${root}/notified'\n`, { mode: 0o755 })
    await writeFile(path, JSON.stringify({ user: { origin: 'https://arx.example', port }, admin: { origin: 'https://admin.arx.example', port: await freePort() },
      historyPort: await freePort(), stateDirectory: join(root, 'state'), authorityDirectory: join(root, 'authority'), volumeDirectory: join(root, 'volumes'),
      administrator: { username: 'operator', email: 'operator@arx.example' }, identityKey: Buffer.alloc(32, 7).toString('base64'),
      login: { lifetimeMs: 60_000, idleMs: 60_000, attemptsPerMinute: 5 },
      supervisor: { endpoint: 'https://127.0.0.1:9', credential: 'c'.repeat(40), requestTimeoutMs: 1000, cancellationTimeoutMs: 1000, stopTimeoutMs: 100 },
      maxWorkspacesPerUser: 2, maxRequestBytes: 65536 }))
    const early = start(path)
    expect(await early.exited).toEqual([1, null])
    expect(await early.stderr).toContain('Current identity authority required')
    expect(await start(path, password).exited).toEqual([0, null])

    const control = start(path)
    // The program handles SIGTERM from the moment it reports ready.
    await vi.waitFor(async () => { expect(await readFile(join(root, 'notified'), 'utf8')).toBe('--ready\n') }, { timeout: LOADER_SMOKE_TEST_TIMEOUT_MS / 2 })
    const [response] = await once(get({ host: '127.0.0.1', port, path: '/auth/session', headers: { host: 'arx.example' } }), 'response') as [IncomingMessage]
    expect(await text(response)).toContain('"authenticated":false')
    control.child.kill('SIGTERM')
    expect(await control.exited).toEqual([0, null])
    expect(await control.stderr).not.toContain('arx-web-auth-control:')
    // A normal stop releases the journal; after a kill, the unit removes the lock.
    await expect(access(join(root, 'authority', 'writer.lock'))).rejects.toThrow('ENOENT')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
