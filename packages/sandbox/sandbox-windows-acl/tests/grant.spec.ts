/**
 * AclWriteGrant tests: the server-side grant materialization — SID parsing
 * fail-closed, ACE add/dispose round-trip against the REAL directory DACL
 * (observed through icacls, the operator's own tool), the recorded path
 * order, and the standing/revocable lifecycle split (workspace ACEs outlive
 * dispose as the reuse cache; temp ACEs revoke). Win32-only, like the other
 * real-FFI suites.
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { AclSandbox, AclWriteGrant, Win32Error } from '../src/index.ts'

const isWin32 = process.platform === 'win32'

/** The directory DACL as icacls renders it (the operator-visible form). */
function icaclsText(path: string): string {
  const result = spawnSync('icacls', [path], { encoding: 'utf8' })
  expect(result.status, `icacls failed: ${result.stderr}`).toBe(0)
  return result.stdout
}

describe.skipIf(!isWin32)('AclWriteGrant (server-side materialization)', () => {
  const scratchDirs: string[] = []
  afterEach(() => {
    for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function scratch(): string {
    const dir = mkdtempSync(join(tmpdir(), 'arx-acl-grant-'))
    scratchDirs.push(dir)
    return dir
  }

  it('create parses the SID fail-closed: a malformed SID throws before anything is granted', () => {
    expect(() => AclWriteGrant.create('S-1-4-abc-1')).toThrow(/ConvertStringSidToSidW/u)
  })

  it('add materializes the ACE (idempotently) and reports grant order; dispose revokes revocable paths and keeps standing paths standing', () => {
    const dir = scratch()
    const standingDir = scratch()
    const grant = AclWriteGrant.create('S-1-4-9000-77')
    grant.add(dir) // revocable: the session-temp lifecycle
    grant.add(standingDir, true) // standing: the workspace reuse cache
    expect(grant.paths).toEqual([standingDir, dir])
    expect(icaclsText(dir)).toContain('S-1-4-9000-77')
    expect(icaclsText(standingDir)).toContain('S-1-4-9000-77')
    // A second add over the standing exact ACE is a DACL-read no-op: the
    // grant stays exactly one ACE (the reuse across sessions/restarts).
    grant.add(dir)
    grant.add(standingDir, true)
    expect(icaclsText(dir)).toContain('S-1-4-9000-77')
    expect(icaclsText(standingDir)).toContain('S-1-4-9000-77')
    grant.dispose()
    expect(icaclsText(dir)).not.toContain('S-1-4-9000-77')
    expect(icaclsText(standingDir)).toContain('S-1-4-9000-77')
  })

  it('a folder that only inherits Modify is refused, and the command in the error makes a confined command work there', async () => {
    const parent = join(scratch(), 'parent')
    mkdirSync(parent)
    // The CI user is an administrator, so the Administrators entry would give it Full control.
    // SIDs name both groups in every display language.
    for (const args of [
      ['/inheritance:r', '/grant:r', `${process.env.USERDOMAIN}\\${userInfo().username}:(OI)(CI)M`],
      ['/remove:g', '*S-1-5-18', '*S-1-5-32-544'],
    ]) {
      const setup = spawnSync('icacls', [parent, ...args], { encoding: 'utf8' })
      expect(setup.status, `icacls ${args.join(' ')}: ${setup.stdout}\n${setup.stderr}`).toBe(0)
    }
    const workspace = join(parent, 'work space')
    mkdirSync(workspace)
    expect(icaclsText(workspace), 'the folder must only inherit Modify').not.toContain('(F)')
    writeFileSync(join(workspace, 'existing.txt'), 'original')
    const temp = join(parent, 'temp')
    mkdirSync(temp)

    const grant = AclWriteGrant.create('S-1-4-9000-80')
    const refusal = (path: string, standing: boolean): Win32Error => {
      try {
        grant.add(path, standing)
      } catch (error) {
        return error as Win32Error
      }
      throw new Error(`the grant on ${path} was not refused: ${icaclsText(path)}\n${spawnSync('whoami', ['/priv'], { encoding: 'utf8' }).stdout}`)
    }
    const run = (error: Win32Error): void => {
      expect(error.win32Code).toBe(5)
      const command = /icacls "[^"]+" \/grant "[^"]+"$/u.exec(error.message)?.[0]
      expect(command, error.message).toBeDefined()
      const fix = spawnSync(command ?? '', { encoding: 'utf8', shell: true })
      expect(fix.status, `${command}: ${fix.stdout}\n${fix.stderr}`).toBe(0)
    }

    run(refusal(workspace, true))
    grant.add(workspace, true)
    expect(icaclsText(join(workspace, 'existing.txt'))).toContain('S-1-4-9000-80')

    // A refused temp directory is removed, so its error names the parent.
    run(refusal(temp, false))
    grant.add(temp)
    grant.dispose()
    expect(icaclsText(temp)).not.toContain('S-1-4-9000-80')

    const sandbox = new AclSandbox({ writableDirs: [workspace], tempDir: temp, writeSid: 'S-1-4-9000-80', tempWriteSid: 'S-1-4-9000-81', mode: 'workspace-write' })
    await sandbox.init()
    try {
      const child = sandbox.spawn({ command: process.execPath, args: ['-e', "require('fs').writeFileSync('existing.txt', 'changed')"], cwd: workspace })
      const { exitCode, stderr } = await child.wait()
      expect(exitCode, stderr.toString()).toBe(0)
    } finally {
      sandbox.dispose()
    }
    expect(readFileSync(join(workspace, 'existing.txt'), 'utf8')).toBe('changed')
  })

  it('two grants with different SIDs coexist and revoke independently', () => {
    const dir = scratch()
    const grantA = AclWriteGrant.create('S-1-4-9000-78')
    const grantB = AclWriteGrant.create('S-1-4-9000-79')
    grantA.add(dir)
    grantB.add(dir)
    expect(icaclsText(dir)).toContain('S-1-4-9000-78')
    expect(icaclsText(dir)).toContain('S-1-4-9000-79')
    grantA.dispose()
    expect(icaclsText(dir)).not.toContain('S-1-4-9000-78')
    expect(icaclsText(dir)).toContain('S-1-4-9000-79')
    grantB.dispose()
    expect(icaclsText(dir)).not.toContain('S-1-4-9000-79')
  })
})
