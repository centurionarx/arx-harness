/**
 * Assembled-app regression for the session writer lease: while another live
 * process holds a session for writing, resuming it through the real Loader
 * composition fails loud, and the error the product user sees names the
 * session, the lock file, and the holding process.
 * @module session-writer-lease-snapshot
 */

import { hostname } from 'node:os'
import { join, dirname, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@arx-ai/cordis'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@arx-ai/arx-loader-smoke'
import SessionStore, {
  SESSION_FORMAT_VERSION,
  SessionId,
  type SessionHeader,
  type SessionPreparation,
} from '@arx-ai/arx-session'
import JsonlSessionPersistence from '@arx-ai/arx-session-persistence-jsonl'
import { describe, expect, it } from 'vitest'

const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), 'workspace-context-resume-snapshots/offline-edit')
const replayFixture = join(fixtureDir, 'replay.jsonl')
const configPath = fileURLToPath(new URL('../workspace-context-resume.cordis.snapshot.yml', import.meta.url))
const binScript = fileURLToPath(new URL('./fixtures/headless-driver.ts', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))
// The resumed-agent fixture in the shared config resumes exactly this id.
const sessionId = SessionId('workspace-context-resume')

describe('session writer lease through the assembled app', () => {
  it('refuses to resume a session that another live process holds for writing', async () => {
    // This test process plays the other writer: its backend holds the session
    // through an unreleased preparation for the whole app run.
    const holder = new Context()
    await holder.plugin(SessionStore)
    let preparation: SessionPreparation | undefined
    let sessionPath = ''
    try {
      const result = await runLoaderSmoke({
        label: 'held-session resume refusal',
        tempDirPrefix: 'arx-writer-lease-',
        binScript,
        libBinScript: binScript,
        configPath,
        binArgs: [configPath, 'Try to resume.'],
        tsconfigPath,
        env: { ARX_SNAPSHOT_FILE: replayFixture },
        expectedExitCode: 1,
        prepare: async (runCwd) => {
          await holder.plugin(JsonlSessionPersistence, { root: join(runCwd, '.sessions'), compression: 'none' })
          const meta: SessionHeader = { version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 1, cwd: runCwd }
          await holder.sessionPersistence.create(meta)
          await holder.sessionPersistence.append(sessionId, [
            { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
            { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
          ])
          sessionPath = holder.sessionPersistence.locate(meta)?.path ?? ''
          preparation = await holder.sessionPersistence.prepare(sessionId)
        },
      })
      expect(result.stderr).toContain(
        `session "${sessionId}" is open for writing in another process: atomic-write: the writer lock at `,
      )
      // macOS reports the temp dir via the /private symlink parent; assert the
      // stable path suffix instead of the realpath-dependent prefix.
      const lockSuffix = `${sessionPath.slice(sessionPath.indexOf(`${sep}.sessions${sep}`))}.lock`
      expect(result.stderr).toContain(
        `${lockSuffix} is held by process ${String(process.pid)} on host "${hostname()}"; close it there, or remove the lock file if that process no longer runs`,
      )
    } finally {
      preparation?.[Symbol.dispose]()
      await holder.fiber.dispose()
    }
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
