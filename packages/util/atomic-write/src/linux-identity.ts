/**
 * Reads of Linux `/proc` for the writer-lock owner protocol: this process's
 * identity and the current stat of another pid. Only Linux can run them, so
 * the other hosts' coverage lanes exclude this module; the decisions over the
 * text they read live in `linux-proc.ts`.
 * @module @arx-ai/arx-atomic-write/linux-identity
 */

import { readFileSync, readlinkSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { NO_LINUX_IDENTITY, parseStat, procBelongsTo, processEnded } from './linux-proc.ts'
import type { LinuxIdentity, ProcessStat } from './linux-proc.ts'

/**
 * The stat of another process from this process's /proc.
 * @param pid - the pid to read.
 * @returns the parsed stat, or undefined once the process is gone or hidden.
 */
async function readProcessStat(pid: number): Promise<ProcessStat | undefined> {
  let stat: string
  try {
    stat = await readFile(`/proc/${pid}/stat`, 'utf8')
  } catch {
    // A process that exited after the liveness probe has no entry, and hidepid hides another user's.
    return undefined
  }
  return parseStat(stat)
}

/** The link target of a /proc entry; null when this kernel or mount does not provide it. */
function procLink(path: string): string | null {
  try {
    return readlinkSync(path)
  } catch {
    // Older kernels lack some namespace links, and a container may mount no /proc.
    return null
  }
}

/**
 * Read this process's Linux identity. Every lock acquisition reads it, so the
 * reads are synchronous: the kernel answers its own /proc entries from memory,
 * while each awaited read waits several times for the event loop, which costs
 * milliseconds per lock in a busy process.
 * @returns every field, or {@link NO_LINUX_IDENTITY} when /proc does not
 *   belong to this process's PID namespace or its boot id, PID namespace, or
 *   own stat cannot be read.
 */
export function linuxIdentity(): LinuxIdentity {
  let status: string
  let bootId: string
  let ownStat: string
  try {
    status = readFileSync('/proc/self/status', 'utf8')
    bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
    ownStat = readFileSync('/proc/self/stat', 'utf8')
  } catch {
    // Without /proc, a boot id, or an own start time, no record can be proven to come from this kernel and process.
    return NO_LINUX_IDENTITY
  }
  if (!procBelongsTo(status, process.pid)) return NO_LINUX_IDENTITY
  const pidNamespace = procLink('/proc/self/ns/pid')
  const stat = parseStat(ownStat)
  if (pidNamespace === null || stat === undefined) return NO_LINUX_IDENTITY
  return { bootId, pidNamespace, timeNamespace: procLink('/proc/self/ns/time'), start: stat.start }
}

/**
 * Whether the process that now holds `pid` is not the recorded owner or has finished.
 * @param pid - the recorded pid, which `process.kill(pid, 0)` found present.
 * @param recordedStart - the start time the record carries; null when unknown.
 * @returns whether the owner is gone; false when the start is unknown or unreadable.
 */
export async function linuxOwnerIsGone(pid: number, recordedStart: string | null): Promise<boolean> {
  if (recordedStart === null) return false
  const current = await readProcessStat(pid)
  return current !== undefined && processEnded(current, recordedStart)
}
