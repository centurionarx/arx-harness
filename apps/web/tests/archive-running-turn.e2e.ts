// Web e2e scenario: archiving a session in the middle of a turn stops its
// work. The override-only replay answers one model call with a background
// Bash job and a foreground Bash call that waits until cancelled. While both
// processes run, the session row menu archives the session; the turn ends
// cancelled by the user, the job is killed, no further model call is issued,
// the session's agent is disposed, and the row disappears.
import { access } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed, vi } from 'vitest'
import type { SessionEvent, SessionId } from '@arx-ai/arx-session'
import {
  assertFixtureInventory, compareOrRefreshGolden, launchWebScaffold, watchConsole, webSnapshotMode,
  type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/archive-running-turn', import.meta.url))
// Override-only fixture: replay.override.json replaces the derived script, so
// the deliberately absent session.jsonl is never read.
const FIXTURE = join(SNAPSHOT_DIR, 'session.jsonl')
const OVERRIDE = join(SNAPSHOT_DIR, 'replay.override.json')
const LOG_EXPECTED = join(SNAPSHOT_DIR, 'session-log.expected.txt')
const MODE = webSnapshotMode()
const PROMPT = 'Start a background job, then run a command that waits until it is cancelled.'

/**
 * Project the archived session's log onto the facts the archive must leave:
 * message sources, tool outcomes, and how the turn ended. Message text, ids,
 * and timestamps are left out.
 * @param events - the session's events in log order.
 * @param jobId - the background job id, replaced by a stable placeholder.
 * @returns one line per relevant event.
 */
function projectLog(events: readonly SessionEvent[], jobId: string): string {
  const lines: string[] = []
  for (const event of events) {
    const data = event.data as Record<string, unknown>
    switch (event.type) {
      case 'user/message':
        lines.push(`user/message ${String((data.source as { kind?: unknown } | undefined)?.kind)}`)
        break
      case 'turn/start':
      case 'step/start':
      case 'step/end':
        lines.push(event.type)
        break
      case 'tool/call':
        lines.push(`tool/call ${String(data.callId)} ${String(data.name)}`)
        break
      case 'tool/result': {
        const message = data.message as { content: { content: { type: string; text?: string }[]; isError?: boolean; toolCallId: string }[] }
        const result = message.content[0]!
        const text = result.content.map(part => part.text ?? `[${part.type}]`).join('').split(jobId).join('{{jobId}}')
        lines.push(`tool/result ${result.toolCallId} ${result.isError === true ? 'error' : 'ok'}: ${text}`)
        break
      }
      case 'turn/end':
        lines.push(`turn/end ${JSON.stringify(data.reason)}`)
        break
      default:
        break
    }
  }
  return lines.join('\n')
}

describe.skipIf(MODE === 'record')('web e2e: archiving a running session stops its work', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  const sessionEvents: SessionEvent[] = []
  let sessionId: SessionId | undefined

  beforeAll(async () => {
    scaffold = await launchWebScaffold({ replayFixture: FIXTURE, replayOverride: OVERRIDE })
    scaffold.ctx.on('session/event', (session, event) => {
      sessionId = session.header.id
      sessionEvents.push(event)
    })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('cancels the turn and kills the job of the session it archives', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-archive-running-turn'))
    const cwd = join(scaffold.workspaceCwd, 'workspace')
    const settled = scaffold.whenTurnSettled(60_000)
    const input = page.locator('textarea').first()
    await input.fill(PROMPT)
    await input.press('Enter')

    // Both processes are running: the job wrote its marker and returned its
    // id, and the foreground call wrote its marker and keeps waiting.
    await vi.waitFor(() => Promise.all([access(join(cwd, 'job-started.txt')), access(join(cwd, 'started.txt'))]), { timeout: 30_000, interval: 100 })
    expect(sessionId).toBeDefined()
    const agent = scaffold.ctx.agents.get(sessionId!)!
    const jobs = scaffold.ctx.jobs.list(agent)
    expect(jobs.map(job => [job.ownerSession, job.status])).toEqual([[sessionId, 'running']])
    const job = jobs[0]!
    // Disposal removes the session's jobs from the registry, so the job's
    // terminal state is observed through the change feed as it happens.
    const jobStates: string[] = []
    const stopWatching = scaffold.ctx.jobs.onJobsChanged(() => {
      const state = scaffold.ctx.jobs.list(agent).find(candidate => candidate.id === job.id)?.status ?? 'removed'
      if (jobStates.at(-1) !== state) jobStates.push(state)
    })

    const sessionRows = page.locator('[role="treeitem"]')
      .filter({ has: page.locator('button[aria-label^="Session actions for "]') })
    await expect.poll(() => sessionRows.count(), { timeout: 10_000 }).toBe(1)
    const row = sessionRows.first()
    const title = await row.locator('[class*="title"]').innerText()
    const actions = row.getByRole('button', { name: `Session actions for ${title}` })
    await vi.waitFor(async () => {
      await row.hover()
      await actions.click({ timeout: 1_000 })
    }, { timeout: 10_000, interval: 100 })
    await page.getByRole('menuitem', { name: 'Archive session' }).click()

    expect(await settled).toBe(sessionId)
    await expect.poll(() => jobStates.at(-1), { timeout: 15_000 }).toBe('removed')
    stopWatching()
    expect(jobStates).toContain('killed')
    await expect.poll(() => sessionRows.count(), { timeout: 10_000 }).toBe(0)
    expect([...scaffold.ctx.workspaceRegistry.archivedSessionIds]).toEqual([sessionId])
    await expect.poll(() => scaffold.ctx.agents.get(sessionId!) === undefined, { timeout: 15_000 }).toBe(true)

    const log = projectLog(sessionEvents, job.id)
    await compareOrRefreshGolden(LOG_EXPECTED, log, MODE)
    expect(tripwire.pageErrors).toEqual([])
  }, 120_000)

  it('keeps the fixture inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['replay.override.json', 'session-log.expected.txt'])
  })
})
