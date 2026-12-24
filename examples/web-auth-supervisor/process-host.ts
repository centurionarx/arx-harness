/**
 * Worker host for tests and this example: every worker is a plain process group of the calling user. It has the
 * lifecycle of the production host, without its isolation, and runs on Linux and macOS only.
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveExampleLaunch } from '@arx-ai/arx-loader-smoke'
import type { WorkerHost } from '../../packages/bundle/web-auth/src/supervisor.ts'

const KILL_AFTER_MS = 5000

/**
 * Create the host.
 * @param root - Private directory for sockets and worker homes; keep it short, because it is part of a socket path.
 * @param volumeRoot - Directory that contains the workspace volumes.
 * @returns The host, the live processes by volume, and everything the workers wrote to stderr.
 */
export function processHost(root: string, volumeRoot: string) {
  const launch = resolveExampleLaunch({
    srcBin: fileURLToPath(new URL('../../packages/bundle/web-auth/src/bin.ts', import.meta.url)),
    tsconfigPath: fileURLToPath(new URL('../../tsconfig.json', import.meta.url)),
  })
  const live = new Map<string, { child: ChildProcess; exited: Promise<unknown>; home: string }>()
  const stderr: string[] = []
  const signal = (child: ChildProcess, name: NodeJS.Signals): void => {
    try { process.kill(-(child.pid as number), name) }
    catch (error) {
      // ESRCH: the group has ended. EPERM: so has the group, but macOS answers this until its last zombie is reaped. The
      // commands of this example do not change their user, so EPERM does not mean a process of another user here.
      if (!['ESRCH', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    }
  }
  const host: WorkerHost = {
    async start(volume) {
      if (live.has(volume)) throw new Error('the volume already has a worker')
      const home = await mkdtemp(join(root, 'w-')), socket = join(home, 's')
      await mkdir(join(volumeRoot, volume), { recursive: true })
      const listener = createServer().listen(socket + '.new')
      await once(listener, 'listening')
      const { fd } = (listener as unknown as { _handle: { fd: number } })._handle
      const child = spawn(launch.command, launch.args, { cwd: join(volumeRoot, volume), detached: true,
        stdio: ['ignore', 'ignore', 'pipe', fd],
        env: { ...launch.env, PATH: process.env.PATH, HOME: join(home, 'home'), ARX_HOME: join(home, 'home', '.arx') } })
      child.stderr?.setEncoding('utf8').on('data', (text: string) => { stderr.push(text) })
      live.set(volume, { child, exited: once(child, 'exit'), home })
      // Closing the listener removes the path it was bound to; the child owns the socket from here on.
      await rename(socket + '.new', socket)
      listener.close()
      return socket
    },
    async stop(volume) {
      const worker = live.get(volume)
      if (worker === undefined) return
      signal(worker.child, 'SIGTERM')
      const timer = setTimeout(() => { signal(worker.child, 'SIGKILL') }, KILL_AFTER_MS)
      try { await worker.exited } finally { clearTimeout(timer) }
      signal(worker.child, 'SIGKILL')
      live.delete(volume)
      await rm(worker.home, { recursive: true, force: true })
    },
    async stopAll() { await Promise.all([...live.keys()].map(volume => host.stop(volume))) },
  }
  return { host, live, stderr }
}
