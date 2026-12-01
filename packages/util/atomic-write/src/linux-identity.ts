/**
 * Reads of Linux `/proc` for the writer-lock owner protocol: this process's
 * identity and the current stat of another pid. Only Linux can run them, so
 * the other hosts' coverage lanes exclude this module; the decisions over the
 * text they read live in `linux-proc.ts`.
 * @module @arx-ai/arx-atomic-write/linux-identity
 */

import { readFile, readlink } from 'node:fs/promises'
import { NO_LINUX_IDENTITY, parseStat, procBelongsTo, processEnded } from './linux-proc.ts'
import type { LinuxIdentity, ProcessStat } from './linux-proc.ts'

/**
 * The stat of `pid` from this process's /proc.
 * @param pid - the pid to read, or `self`.
 * @returns the parsed stat, or undefined once the process is gone or hidden.
 */
async function readProcessStat(pid: number | 'self'): Promise<ProcessStat | undefined> {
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
async function procLink(path: string): Promise<string | null> {
  try {
    return await readlink(path)
  } catch {
    // Older kernels lack some namespace links, and a container may mount no /proc.
    return null
  }
}

/**
 * Read this process's Linux identity.
 * @returns every field, or {@link NO_LINUX_IDENTITY} when /proc does not
 *   belong to this process's PID namespace or its boot id, PID namespace, or
 *   own stat cannot be read.
 */
export async function linuxIdentity(): Promise<LinuxIdentity> {
  let status: string
  let bootId: string
  try {
    status = await readFile('/proc/self/status', 'utf8')
    bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim()
  } catch {
    // Without /proc, or without a boot id, no record can be proven to come from this kernel.
    return NO_LINUX_IDENTITY
  }
  if (!procBelongsTo(status, process.pid)) return NO_LINUX_IDENTITY
  const pidNamespace = await procLink('/proc/self/ns/pid')
  const stat = await readProcessStat('self')
  if (pidNamespace === null || stat === undefined) return NO_LINUX_IDENTITY
  return { bootId, pidNamespace, timeNamespace: await procLink('/proc/self/ns/time'), start: stat.start }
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
