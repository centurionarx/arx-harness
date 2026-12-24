/**
 * Worker host over the systemd units in `systemd/`: one socket-activated service instance per workspace volume.
 * The units own isolation and limits; this module only starts and stops instances and checks that nothing is left.
 * @module @arx-ai/arx-web-auth/systemd-host
 */
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import type { WorkerHost } from './supervisor.ts'

const run = promisify(execFile)

/** Locations that the units define. */
export interface SystemdHostOptions {
  /** Deadline of one `systemctl` call. It must exceed twice the `TimeoutStopSec` of the worker unit. */
  readonly commandTimeoutMs: number
  /** Directory of the worker sockets. */
  readonly socketDirectory: string
  /** Control group of the slice that contains every worker, and nothing else. */
  readonly controlGroup: string
}

/**
 * Create the host.
 * @param options - Deadline and unit locations.
 * @returns A host whose stops resolve only when the kernel reports no process in the worker's control group.
 */
export function systemdHost(options: SystemdHostOptions): WorkerHost {
  const { commandTimeoutMs, socketDirectory, controlGroup } = options
  const systemctl = async (...args: string[]): Promise<void> => {
    await run('systemctl', ['--no-ask-password', ...args], { timeout: commandTimeoutMs, killSignal: 'SIGKILL' })
  }
  /** A unit can be stopped while a process that ignored SIGKILL remains, so the unit state proves nothing. */
  const stopped = async (name: string, group: string): Promise<void> => {
    // The socket goes first: a pending connection would otherwise start the service again.
    await systemctl('stop', `arx-worker@${name}.socket`, `arx-worker@${name}.service`)
    let events: string
    try { events = await readFile(`${group}/cgroup.events`, 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return // systemd removed the empty group.
      throw error
    }
    if (!/^populated 0$/m.test(events)) throw new Error('worker processes remain after the stop')
  }
  return {
    async start(volume) {
      await systemctl('start', `arx-worker@${volume}.socket`)
      return `${socketDirectory}/${volume}.sock`
    },
    stop: volume => stopped(volume, `${controlGroup}/arx-worker@${volume}.service`),
    stopAll: () => stopped('*', controlGroup),
  }
}
