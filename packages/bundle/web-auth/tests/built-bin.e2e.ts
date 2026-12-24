/** The worker process as the service manager starts it: a listening socket on descriptor 3 and the volume as cwd. */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, resolveExampleLaunch } from '@arx-ai/arx-loader-smoke'
import { WORKER_ASSIGNMENT_PATH } from '../src/index.ts'
import { assignment, relay } from './relay.ts'

const launch = resolveExampleLaunch({
  srcBin: fileURLToPath(new URL('../src/bin.ts', import.meta.url)),
  tsconfigPath: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)),
})
let root: string
let peer: Awaited<ReturnType<typeof relay>>
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'arx-web-auth-bin-')))
  await mkdir(join(root, 'volume'))
  peer = await relay(root)
})
afterEach(async () => {
  peer.server.close(); peer.server.closeAllConnections()
  await rm(root, { recursive: true, force: true })
})

async function start() {
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const { port } = listener.address() as AddressInfo
  const { fd } = (listener as unknown as { _handle: { fd: number } })._handle
  const child = spawn(launch.command, launch.args, { cwd: join(root, 'volume'), stdio: ['ignore', 'ignore', 'pipe', fd],
    env: { ...launch.env, PATH: process.env.PATH, HOME: root, ARX_HOME: join(root, 'home') } })
  // The child holds its own copy; this process must not accept its connections.
  listener.close()
  const assign = (body: unknown) => fetch(`http://127.0.0.1:${String(port)}${WORKER_ASSIGNMENT_PATH}`,
    { method: 'POST', body: JSON.stringify(body) })
  return { child, exited: once(child, 'exit'), stderr: text(child.stderr!), assign }
}

// The worker is Linux-only: Windows has no inherited listening descriptor.
describe.skipIf(process.platform === 'win32')('arx-web-auth-worker process', () => {
  it('serves its assignment on the inherited socket and exits cleanly on SIGTERM', async () => {
    const worker = await start()
    const life = await worker.assign(assignment(peer))
    expect(life.status).toBe(200)
    expect((await worker.assign(assignment(peer))).status).toBe(409)
    worker.child.kill('SIGTERM')
    await expect(life.text()).rejects.toThrow()
    expect(await worker.exited).toEqual([0, null])
    expect(await worker.stderr).toBe('')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('exits with 1 after a refused assignment and names the cause only on stderr', async () => {
    const worker = await start()
    const response = await worker.assign({ ...assignment(peer), workerId: 'reused' })
    expect([response.status, await response.text()]).toEqual([500, ''])
    expect(await worker.exited).toEqual([1, null])
    expect(await worker.stderr).toContain('arx-web-auth-worker: assignment failed: ')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
