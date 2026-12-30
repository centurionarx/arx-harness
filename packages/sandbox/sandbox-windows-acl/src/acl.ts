/**
 * ACL editing helpers: grant/revoke a capability SID on a directory via
 * SetEntriesInAclW + SetNamedSecurityInfoW (the same calls the POC uses, with
 * the failure handling the POC lacks). A grant also labels the directory
 * Low, in the same call, so the Low-integrity confined token can write and
 * delete inside it. Every API call is checked and every
 * failure is reported with the API name, the exact Win32 code, the formatted
 * system text, and the affected path.
 *
 * Concurrency: grants are read-merge-write against the directory's CURRENT
 * DACL, and the whole get-merge-set sequence runs under a per-path exclusive
 * LockFileEx lock (see {@link withPathLock}) so concurrent sandbox instances
 * cannot clobber each other's ACEs.
 * @module @arx-ai/arx-sandbox-windows-acl/acl
 */

import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, join } from 'node:path'

import { allocNullPtrSlot, allocOverlapped, allocPtrSlot, decodePtr, decodeUint8At, decodeUint16At, decodeUint32At, getTempPath, isInvalidHandle, isNullPtr, ptrAddress, sameSidAt, throwLastError, throwWin32 } from './ffi.ts'
import type { NativePtr, Win32Bindings } from './ffi.ts'
import { Win32Error } from './errors.ts'
import * as abi from './win32-abi.ts'

/**
 * Pack one EXPLICIT_ACCESS_W (48 bytes, layout verified by abi-probe.cpp):
 * perms@0, mode@4, inheritance@8, Trustee@16 { pMultipleTrustee@16,
 * MultipleTrusteeOperation@24, TrusteeForm@28, TrusteeType@32, ptstrName@40 }.
 * `permissions` is the access mask; the POC passes 0 for REVOKE_ACCESS, which
 * removes every ACE for the trustee.
 * @param sidPtr - the trustee SID the entry names.
 * @param mode - the access mode (GRANT_ACCESS or REVOKE_ACCESS).
 * @param permissions - the access mask to grant (0 for REVOKE_ACCESS).
 * @returns the packed entry buffer.
 */
export function buildExplicitAccess(sidPtr: NativePtr, mode: number, permissions: number): Buffer {
  const entry = Buffer.alloc(abi.EXPLICIT_ACCESS_W_SIZE)
  entry.writeUInt32LE(permissions, 0) // grfAccessPermissions
  entry.writeUInt32LE(mode, 4) // grfAccessMode
  entry.writeUInt32LE(abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT, 8) // grfInheritance: OI|CI
  entry.writeUInt32LE(abi.NO_MULTIPLE_TRUSTEE, 24) // Trustee.MultipleTrusteeOperation
  entry.writeUInt32LE(abi.TRUSTEE_IS_SID, 28) // Trustee.TrusteeForm
  entry.writeUInt32LE(abi.TRUSTEE_IS_UNKNOWN, 32) // Trustee.TrusteeType
  entry.writeBigUInt64LE(ptrAddress(sidPtr), 40) // Trustee.ptstrName = the capability SID
  return entry
}

/**
 * One lock file per protected path: `<GetTempPathW()>\arx-acl-locks\<first 16
 * hex of sha256(lowercased path)>.lock`. The lock root derives from
 * GetTempPathW (never from runner argv or ARX_HOME), and the lowercasing
 * maps Windows's case-insensitive path spellings onto one lock.
 * @param api - the binding table.
 * @param path - the protected directory (absolute).
 * @returns the lock file path for that directory.
 */
export function lockFilePath(api: Win32Bindings, path: string): string {
  const digest = createHash('sha256').update(path.toLowerCase()).digest('hex').slice(0, 16)
  return join(getTempPath(api), 'arx-acl-locks', `${digest}.lock`)
}

/**
 * Run `action` holding the per-path exclusive lock: CreateFileW
 * (OPEN_ALWAYS, shared read/write but NOT delete — a deletable lock file
 * could be removed and recreated under the holder, letting two processes
 * hold "the same" lock), then a one-byte LockFileEx
 * (LOCKFILE_EXCLUSIVE_LOCK, zeroed OVERLAPPED = lock from offset 0 on the
 * synchronous handle — see allocOverlapped for why not NULL), then
 * UnlockFileEx + CloseHandle. Fail-closed: open/lock/unlock/close failures
 * throw like every other Win32 call in this package; an `action` failure
 * still unlocks (best-effort) and rethrows the original error.
 * @param api - the binding table.
 * @param path - the protected directory (absolute).
 * @param action - the get-merge-set sequence to serialize.
 * @returns the action's result.
 */
export function withPathLock<T>(api: Win32Bindings, path: string, action: () => T): T {
  const lockPath = lockFilePath(api, path)
  mkdirSync(dirname(lockPath), { recursive: true })
  const handle = api.createFileW(
    lockPath,
    abi.GENERIC_READ | abi.GENERIC_WRITE,
    abi.FILE_SHARE_READ | abi.FILE_SHARE_WRITE,
    null, abi.OPEN_ALWAYS, 0, null,
  )
  if (isInvalidHandle(handle)) throwLastError(api, 'CreateFileW', lockPath)
  const overlapped = allocOverlapped() // stays zeroed: offset 0, hEvent NULL
  if (api.lockFileEx(handle, abi.LOCKFILE_EXCLUSIVE_LOCK, 0, 1, 0, overlapped) === 0) {
    const win32Code = api.getLastError()
    api.closeHandle(handle) // best-effort on the lock-failure path
    throwWin32(api, 'LockFileEx', win32Code, lockPath)
  }

  let result: T
  try {
    result = action()
  } catch (error) {
    // Best-effort release on the action-failure path: cleanup failures must
    // not mask the action's error.
    api.unlockFileEx(handle, 0, 1, 0, overlapped)
    api.closeHandle(handle)
    throw error
  }
  if (api.unlockFileEx(handle, 0, 1, 0, overlapped) === 0) {
    const win32Code = api.getLastError()
    api.closeHandle(handle) // best-effort on the unlock-failure path
    throwWin32(api, 'UnlockFileEx', win32Code, lockPath)
  }
  if (api.closeHandle(handle) === 0) throwLastError(api, 'CloseHandle', `lock file ${lockPath}`)
  return result
}

/**
 * Read the directory's current explicit DACL via GetNamedSecurityInfoW, and
 * its mandatory label when `withLabel` is set (LABEL_SECURITY_INFORMATION
 * needs only READ_CONTROL). Allocation contract (the POC's RevokeAccess,
 * minus its missing checks): the returned ACL pointers sit INSIDE the
 * security descriptor allocation — only the descriptor may be LocalFree'd,
 * and it must not be freed before SetEntriesInAclW has consumed the ACL.
 * Freeing an ACL pointer itself corrupts the heap (verified the hard way).
 * @param api - the binding table.
 * @param path - the directory whose security is read.
 * @param withLabel - also read the mandatory label.
 * @returns the current explicit DACL and label ACL (null when absent) and their owning descriptor.
 */
function readCurrentSecurity(
  api: Win32Bindings,
  path: string,
  withLabel: boolean,
): { oldAcl: NativePtr | null; labelAcl: NativePtr | null; descriptor: NativePtr | null } {
  const ownerSlot = allocPtrSlot()
  const groupSlot = allocPtrSlot()
  const daclSlot = allocPtrSlot()
  const saclSlot = allocNullPtrSlot()
  const descriptorSlot = allocPtrSlot()
  const readResult = api.getNamedSecurityInfoW(
    path, abi.SE_FILE_OBJECT, abi.DACL_SECURITY_INFORMATION | (withLabel ? abi.LABEL_SECURITY_INFORMATION : 0),
    ownerSlot, groupSlot, daclSlot, saclSlot, descriptorSlot,
  )
  if (readResult !== abi.ERROR_SUCCESS) throwWin32(api, 'GetNamedSecurityInfoW', readResult, path)
  return { oldAcl: decodePtr(daclSlot), labelAcl: withLabel ? decodePtr(saclSlot) : null, descriptor: decodePtr(descriptorSlot) }
}

/**
 * The SACL every granted root carries: one SYSTEM_MANDATORY_LABEL_ACE for
 * the Low level with NO_WRITE_UP, inherited by subdirectories and files
 * (OI|CI). The confined token runs at Low (`setTokenIntegrityLow` in
 * token.ts), so only Low-labeled trees pass its mandatory integrity check
 * for write and delete access. Layout: ACL header (AclRevision@0,
 * AclSize@2, AceCount@4; 8 bytes), ACE header (AceType@8, AceFlags@9,
 * AceSize@10), Mask@12, inline SID@16 (12 bytes).
 * @returns the self-contained label ACL.
 */
export function buildLowLabelSacl(): Buffer {
  const aceSize = 8 + abi.LOW_INTEGRITY_SID.length
  const acl = Buffer.alloc(8 + aceSize)
  acl.writeUInt8(abi.ACL_REVISION, 0)
  acl.writeUInt16LE(acl.length, 2)
  acl.writeUInt16LE(1, 4)
  acl.writeUInt8(abi.SYSTEM_MANDATORY_LABEL_ACE_TYPE, 8)
  acl.writeUInt8(abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT, 9)
  acl.writeUInt16LE(aceSize, 10)
  acl.writeUInt32LE(abi.SYSTEM_MANDATORY_LABEL_NO_WRITE_UP, 12)
  Buffer.from(abi.LOW_INTEGRITY_SID).copy(acl, 16)
  return acl
}

/**
 * Explain an access-denied grant and give the command that fixes it. Setting
 * the label needs WRITE_OWNER, which neither Modify access nor ownership
 * includes. The command is for a Command Prompt: PowerShell would expand
 * `$` in a double-quoted path. A path that contains `%NAME%` of a defined
 * variable still needs editing. The text is one line because the runner's callers keep
 * only the matched stderr line. It starts with the cause, because the Client
 * shows only the start of a failed command's error until the user expands it,
 * and ends with the command so it can be copied.
 * @param folder - the directory whose rights the user must change.
 * @param summary - the failed call, path, and Win32 code.
 * @returns the error message, addressed to the reader of a failed command.
 */
function accessDeniedAdvice(folder: string, summary: string): string {
  const { username } = userInfo()
  const domain = process.env.USERDOMAIN
  const account = domain === undefined ? username : `${domain}\\${username}`
  // A closing \" would escape the quote, so a drive root is spelled `D:\.`.
  const quotable = folder.endsWith('\\') ? `${folder}.` : folder
  return `Modify access is not enough: to run sandboxed commands here, the account ${account} needs Full control of "${folder}", `
    + 'which adds the rights WRITE_DAC and WRITE_OWNER. Being the owner of the folder is not enough either. '
    + `Windows refused the change (${summary}). `
    + 'If the account already has Full control, something else blocks the change, such as a deny entry. Otherwise use a folder where it has Full control, or have the user run this command once at a Command Prompt, '
    + `opened as administrator if Windows denies it otherwise: icacls "${quotable}" /grant "${account}:(OI)(CI)F"`
}

/**
 * The directory that the access-denied error of a private temp grant names:
 * its parent, because the owner removes the directory itself after the
 * failure. A drive root is never suggested, because the rights would then
 * reach the whole drive.
 * @param tempDir - the private temp directory whose grant may be refused.
 * @returns the parent directory, or `tempDir` when the parent is a root.
 */
export function tempAdviceFolder(tempDir: string): string {
  const parent = dirname(tempDir)
  return dirname(parent) === parent ? tempDir : parent
}

/**
 * Shared tail of grantWrite and revokeWrite: merge `entry` into `oldAcl`
 * (null = no explicit DACL yet; SetEntriesInAclW builds one from scratch),
 * free the descriptor before applying the merged ACL, apply it (with the Low
 * label when `labelSacl` is given, in the same SetNamedSecurityInfoW call so
 * the tree propagates once), then free the merged ACL — checking every call
 * and reporting with the caller's label.
 * @param api - the binding table.
 * @param path - the directory the DACL edit applies to.
 * @param entry - the EXPLICIT_ACCESS_W to merge (grant or revoke).
 * @param oldAcl - the current explicit DACL (from {@link readCurrentSecurity}).
 * @param descriptor - the descriptor allocation owning `oldAcl`.
 * @param labelSacl - the label to apply alongside the DACL, or null to leave the label untouched.
 * @param label - the caller's name for error details.
 * @param adviceFolder - the directory an access-denied error tells the user to change, or null for no advice.
 */
function mergeAndApply(
  api: Win32Bindings,
  path: string,
  entry: Buffer,
  oldAcl: NativePtr | null,
  descriptor: NativePtr | null,
  labelSacl: Buffer | null,
  label: string,
  adviceFolder: string | null,
): void {
  const newAclSlot = allocPtrSlot()
  const mergeResult = api.setEntriesInAclW(1, entry, oldAcl, newAclSlot)
  if (mergeResult !== abi.ERROR_SUCCESS) {
    if (descriptor !== null) api.localFree(descriptor) // frees the ACL block too
    throwWin32(api, 'SetEntriesInAclW', mergeResult, `${label}(${path})`)
  }
  const newAcl = decodePtr(newAclSlot)
  if (newAcl === null) {
    if (descriptor !== null) api.localFree(descriptor)
    throwWin32(api, 'SetEntriesInAclW', api.getLastError(), `${label}(${path}): null new ACL`)
  }

  // The descriptor block (oldAcl included) is dead after the merge — free it
  // before applying, exactly like the POC.
  const freedDescriptor = descriptor !== null ? api.localFree(descriptor) : null
  const applyResult = api.setNamedSecurityInfoW(
    path, abi.SE_FILE_OBJECT, abi.DACL_SECURITY_INFORMATION | (labelSacl === null ? 0 : abi.LABEL_SECURITY_INFORMATION),
    null, null, newAcl, labelSacl,
  )
  const freedNew = api.localFree(newAcl)
  if (applyResult !== abi.ERROR_SUCCESS) {
    const target = `${label}(${path})${labelSacl === null ? '' : ' DACL and Low label'}`
    if (adviceFolder !== null && applyResult === abi.ERROR_ACCESS_DENIED) {
      throw new Win32Error('SetNamedSecurityInfoW', applyResult, target, summary => accessDeniedAdvice(adviceFolder, summary))
    }
    throwWin32(api, 'SetNamedSecurityInfoW', applyResult, target)
  }
  if (freedDescriptor !== null && !isNullPtr(freedDescriptor)) throwLastError(api, 'LocalFree', `${label}(${path}) descriptor`)
  if (!isNullPtr(freedNew)) throwLastError(api, 'LocalFree', `${label}(${path}) new ACL`)
}

/**
 * True when the explicit DACL already carries the EXACT write grant this
 * module would add (Allow ACE, OI|CI inheritance, {@link abi.GRANT_MASK}, the
 * capability SID). Every field is read through koffi.decode at pointer offsets —
 * no memcpy, no pointer arithmetic. The ACE's SID is INLINE (embedded in the
 * ACE after the 4-byte mask — there is no pointer to read; reading one
 * yields garbage addresses and crashed EqualSid, verified by gdb), so it is
 * compared field-by-field against the capability SID through bounded offset
 * reads ({@link sameSidAt}). A malformed header reads as "no exact grant"
 * so the caller falls back to the merge-apply path, which owns the robust
 * failure handling.
 * @param oldAcl - the current explicit DACL pointer (from {@link readCurrentSecurity}).
 * @param sidPtr - the capability SID to match.
 * @returns whether the exact grant ACE is already present.
 */
function hasExactGrant(oldAcl: NativePtr, sidPtr: NativePtr): boolean {
  const aclSize = decodeUint16At(oldAcl, 2)
  const aceCount = decodeUint16At(oldAcl, 4)
  if (aclSize < 8 || aclSize > 1_048_576) return false // implausible: fall back to the merge path
  let offset = 8 // the first ACE follows the 8-byte ACL header
  for (let index = 0; index < aceCount; index++) {
    // ACE_HEADER: AceType@0, AceFlags@1, AceSize@2 (WORD);
    // ACCESS_ALLOWED_ACE: Mask@4, inline SID@8.
    const aceSize = decodeUint16At(oldAcl, offset + 2)
    if (aceSize < 8 || offset + aceSize > aclSize) return false // implausible: fall back to the merge path
    const exact = decodeUint8At(oldAcl, offset) === abi.ACCESS_ALLOWED_ACE_TYPE
      && decodeUint8At(oldAcl, offset + 1) === abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT
      && decodeUint32At(oldAcl, offset + 4) === abi.GRANT_MASK
    if (exact && sameSidAt(oldAcl, offset + 8, sidPtr, 0)) return true
    offset += aceSize
  }
  return false
}

/**
 * True when the label ACL carries the EXACT label {@link buildLowLabelSacl}
 * writes (SYSTEM_MANDATORY_LABEL_ACE, OI|CI, NO_WRITE_UP, S-1-16-4096),
 * read field by field like {@link hasExactGrant}. A malformed header reads as
 * "no exact label" so the caller re-applies it.
 * @param labelAcl - the label ACL pointer (from {@link readCurrentSecurity}).
 * @returns whether the exact Low label is already present.
 */
function hasLowLabel(labelAcl: NativePtr): boolean {
  const aclSize = decodeUint16At(labelAcl, 2)
  const aceCount = decodeUint16At(labelAcl, 4)
  if (aclSize < 8 || aclSize > 1_048_576) return false
  let offset = 8
  for (let index = 0; index < aceCount; index++) {
    const aceSize = decodeUint16At(labelAcl, offset + 2)
    if (aceSize < 8 || offset + aceSize > aclSize) return false
    const exact = decodeUint8At(labelAcl, offset) === abi.SYSTEM_MANDATORY_LABEL_ACE_TYPE
      && decodeUint8At(labelAcl, offset + 1) === abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT
      && decodeUint32At(labelAcl, offset + 4) === abi.SYSTEM_MANDATORY_LABEL_NO_WRITE_UP
      && aceSize === 8 + abi.LOW_INTEGRITY_SID.length
      && abi.LOW_INTEGRITY_SID.every((byte, at) => decodeUint8At(labelAcl, offset + 8 + at) === byte)
    if (exact) return true
    offset += aceSize
  }
  return false
}

/**
 * Grant `GRANT_MASK` (Write+Delete, displays as "Modify") to the capability SID
 * on `path`, and label `path` Low, both inheriting to subcontainers and
 * objects. The confined token runs at Low integrity, so without the label it
 * could not write or delete inside the granted tree. Idempotent: when the
 * directory already carries the exact ACE AND the exact Low label (the
 * standing workspace grant surviving from a previous server lifetime), the
 * SetNamedSecurityInfoW apply is SKIPPED — it would otherwise re-propagate
 * across the whole tree (eager inheritance; minutes on large workspaces). A
 * directory with the ACE but no label (granted before the label existed)
 * takes one apply, which propagates both. Otherwise read-merge-write: the
 * new ACE merges into the directory's CURRENT explicit DACL (same shape as
 * {@link revokeWrite}), so pre-existing explicit ACEs survive. Runs under
 * the per-path lock. Preconditions: the caller owns the directory (owner
 * implicit WRITE_DAC, the POC's precondition) and holds WRITE_OWNER on it,
 * which setting a mandatory label requires.
 * @param api - the binding table.
 * @param path - the directory whose DACL gains the grant (the workspace or temp root).
 * @param sidPtr - the capability SID the ACE names.
 * @param adviceFolder - the directory an access-denied error tells the user to change; a
 *   private temp directory passes {@link tempAdviceFolder}.
 */
export function grantWrite(api: Win32Bindings, path: string, sidPtr: NativePtr, adviceFolder: string = path): void {
  withPathLock(api, path, () => {
    const { oldAcl, labelAcl, descriptor } = readCurrentSecurity(api, path, true)
    if (oldAcl !== null && hasExactGrant(oldAcl, sidPtr) && labelAcl !== null && hasLowLabel(labelAcl)) {
      // The exact ACE and label stand: releasing the descriptor is the whole operation.
      if (descriptor !== null) {
        const freed = api.localFree(descriptor)
        if (!isNullPtr(freed)) throwLastError(api, 'LocalFree', `grantWrite(${path}) descriptor`)
      }
      return
    }
    mergeAndApply(api, path, buildExplicitAccess(sidPtr, abi.GRANT_ACCESS, abi.GRANT_MASK), oldAcl, descriptor, buildLowLabelSacl(), 'grantWrite', adviceFolder)
  })
}

/**
 * Remove every ACE for the capability SID from the directory DACL (REVOKE_ACCESS
 * merge — other entries are preserved). Returns whether an ACE removal was
 * attempted (false when the directory carries no DACL at all).
 *
 * Runs under the per-path lock (the whole get-merge-set sequence); the
 * descriptor/ACL allocation contract lives on {@link readCurrentSecurity}.
 * @param api - the binding table.
 * @param path - the directory whose DACL loses the capability-SID ACEs.
 * @param sidPtr - the capability SID whose ACEs are removed.
 * @returns whether an ACE removal was attempted (false when the directory carries no DACL at all).
 */
export function revokeWrite(api: Win32Bindings, path: string, sidPtr: NativePtr): boolean {
  return withPathLock(api, path, () => {
    const { oldAcl, descriptor } = readCurrentSecurity(api, path, false)
    if (oldAcl === null) {
      if (descriptor !== null) {
        const freed = api.localFree(descriptor)
        if (!isNullPtr(freed)) throwLastError(api, 'LocalFree', `revokeWrite(${path}) descriptor`)
      }
      return false
    }
    mergeAndApply(api, path, buildExplicitAccess(sidPtr, abi.REVOKE_ACCESS, 0), oldAcl, descriptor, null, 'revokeWrite', null)
    return true
  })
}
