/**
 * Pure decisions over Linux `/proc` text for the writer-lock owner protocol:
 * parsing a stat line, checking that a `/proc` mount belongs to this process's
 * PID namespace, comparing two process identities, and judging whether a pid
 * now names a finished or later process. They read nothing, so every host's
 * coverage lane pins them with fixed input.
 * @module @arx-ai/arx-atomic-write/linux-proc
 */

/** The Linux fields of a lock owner's identity; each is null when unknown. */
export interface LinuxIdentity {
  /** Kernel boot id, which tells two kernels apart. */
  bootId: string | null
  /** PID namespace link, which gives a pid its meaning. */
  pidNamespace: string | null
  /** Time namespace link, which shifts the start times /proc reports; null on kernels without one. */
  timeNamespace: string | null
  /** Start time of the process in clock ticks, which tells a reused pid apart. */
  start: string | null
}

/** The identity of a process whose Linux fields are unknown, or of a process outside Linux. */
export const NO_LINUX_IDENTITY: LinuxIdentity = { bootId: null, pidNamespace: null, timeNamespace: null, start: null }

/** The fields of one `/proc/<pid>/stat` line that the protocol reads. */
export interface ProcessStat {
  /** One-letter process state; `Z` is a zombie and `X` a dead task. */
  state: string
  /** Start time in clock ticks since boot (field 22). */
  start: string
}

/**
 * Parse the state and start time of one `/proc/<pid>/stat` line.
 * @param stat - the complete line; the command name before the state may contain spaces and parentheses.
 * @returns the two fields, or undefined when the line is malformed.
 */
export function parseStat(stat: string): ProcessStat | undefined {
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  const [state] = fields
  const start = fields[19]
  return state === undefined || state === '' || start === undefined ? undefined : { state, start }
}

/**
 * Whether a `/proc/self/status` text comes from this process's own PID
 * namespace. A /proc mounted from another namespace names other processes
 * under the same pids; in the process's own one, `NSpid` lists exactly its
 * own pid.
 * @param status - the text of `/proc/self/status`.
 * @param pid - this process's pid.
 * @returns whether /proc can be trusted to name this process's pids.
 */
export function procBelongsTo(status: string, pid: number): boolean {
  const nsPids = /^NSpid:\s*(.+)$/m.exec(status)?.[1]?.trim().split(/\s+/)
  return nsPids?.length === 1 && nsPids[0] === String(pid)
}

/**
 * Whether two Linux identities name the same PID space: the same kernel boot
 * and PID and time namespaces, with the boot id known.
 * @param owner - the identity a lock record carries.
 * @param local - this process's identity.
 * @returns whether the owner's pid means the same process here.
 */
export function sharesLinuxProcessSpace(owner: LinuxIdentity, local: LinuxIdentity): boolean {
  return local.bootId !== null
    && owner.bootId === local.bootId
    && owner.pidNamespace === local.pidNamespace
    && owner.timeNamespace === local.timeNamespace
}

/**
 * Whether the process that now holds a recorded pid is not the recorded one,
 * or has finished: a zombie or dead task, or a process with another start.
 * @param current - the stat of the pid as it is now.
 * @param recordedStart - the start time the lock record carries.
 * @returns whether the recorded owner is gone.
 */
export function processEnded(current: ProcessStat, recordedStart: string): boolean {
  return current.state === 'Z' || current.state === 'X' || current.start !== recordedStart
}
