/**
 * Real Windows check of the text-document opener: `path-opener.spec.ts` mocks
 * the child process, so only this file proves that PowerShell accepts the
 * command, that Notepad receives the whole path, and that the call returns
 * while Notepad stays open.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { openNativeTextFile } from '../src/path-opener.ts'
import { runNativeCommand } from '../src/runner.ts'

interface NotepadProcess { ProcessId: number; CommandLine: string | null }

/** List the running Notepad processes with their command lines. */
async function notepads(signal: AbortSignal): Promise<NotepadProcess[]> {
  const { stdout } = await runNativeCommand('powershell.exe', [
    '-NoProfile',
    '-Command',
    "ConvertTo-Json -Compress @(Get-CimInstance Win32_Process -Filter \"Name='notepad.exe'\" | Select-Object ProcessId, CommandLine)",
  ], signal)
  return JSON.parse(stdout) as NotepadProcess[]
}

it.skipIf(process.platform !== 'win32')('opens a .yaml document in Notepad with its whole path', async ({ signal, onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), "arx o'reilly files-"))
  const file = join(dir, 'settings.yaml')
  writeFileSync(file, 'locale: {}\n')
  const opened = async (listing: AbortSignal) =>
    (await notepads(listing)).filter(({ CommandLine }) => CommandLine?.includes(`"${file}"`))
  // A hook also completes after a test timeout, which aborts the test's signal
  // and does not wait for a `finally` block.
  onTestFinished(async () => {
    try {
      for (const { ProcessId } of await opened(AbortSignal.timeout(15_000))) process.kill(ProcessId)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  }, 20_000)
  await openNativeTextFile(file, signal)
  await expect.poll(() => opened(signal), { timeout: 30_000, interval: 500 }).toHaveLength(1)
}, 60_000)
