// Web e2e scenario: archiving an idle session ends the work it still owns in
// the background. Its continuable subagent holds a model turn open through a
// replay hang entry and a Schedule reminder is due 15 seconds later. The
// session row menu archives the parent; the child turn ends aborted, both
// agents leave the live registry, and the reminder's due time passes without
// a new parent turn.
//
// Replay-binding note: only the PRIMARY script can hang, and scripts bind by
// first-call order, so the child issues the composition's first model call
// (claiming the overridden primary), and the parent's one UI prompt, which
// makes its session row appear, binds to a derived child fixture afterwards.
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed, vi } from 'vitest'
import type { Agent } from '@arx-ai/arx-agent'
import { CallId } from '@arx-ai/arx-llm'
import type { SessionEvent, SessionId } from '@arx-ai/arx-session'
import {
  assertFixtureInventory, compareOrRefreshGolden, launchWebScaffold, watchConsole, webSnapshotMode,
  type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const BASE_FIXTURE = fileURLToPath(new URL('./snapshots/live-interactions/session.jsonl', import.meta.url))
const OVERLAY = fileURLToPath(new URL('../../../examples/web-schedule/cordis.yml', import.meta.url))
const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/archive-background-work', import.meta.url))
const LOG_EXPECTED = join(SNAPSHOT_DIR, 'background-log.expected.txt')
const MODE = webSnapshotMode()
// Long enough that the archive lands before the reminder on a slow runner;
// the test then waits past the due time.
const REMINDER_SECONDS = 15

/** Poll a synchronous condition (hook-safe; expect.poll is test-body only). */
async function waitFor(predicate: () => boolean, what: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise<void>(resolve => setTimeout(resolve, 10))
  }
}

/**
 * Name a session's live Agent state without printing the Agent itself.
 * @param scaffold - the booted web scaffold.
 * @param id - the session identity.
 * @returns the live status, or `disposed` once the Agent left the registry.
 */
function liveState(scaffold: WebScaffold, id: SessionId): string {
  return scaffold.ctx.agents.get(id)?.status ?? 'disposed'
}

/**
 * Project one session's events to their types, with the turn-end reason and
 * the inbox splice target, inserted sources, and outcome spelled out. Ids,
 * message text, and timestamps are left out.
 * @param events - the session's events in log order.
 * @returns one line per event.
 */
function projectTail(events: readonly SessionEvent[]): string[] {
  return events.map((event) => {
    if (event.type === 'turn/end') return `turn/end ${JSON.stringify(event.data.reason)}`
    if (event.type !== 'agent/inbox/spliced') return event.type
    const data = event.data as { target: string; inserted: { source: { kind: string } }[]; removedCount?: number; outcome?: string }
    const inserted = data.inserted.map(message => message.source.kind).join(',')
    return `agent/inbox/spliced ${data.target}${inserted === '' ? '' : ` inserted=${inserted}`}`
      + `${data.removedCount === undefined ? '' : ` removed=${data.removedCount}`}${data.outcome === undefined ? '' : ` outcome=${data.outcome}`}`
  })
}

describe.skipIf(MODE === 'record')('web e2e: archiving an idle session ends its background work', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let sidecarRoot: string
  let readyFile: string
  let parent: Agent
  let childId: SessionId
  let tripwire: ReturnType<typeof watchConsole>
  const eventsBySession = new Map<string, SessionEvent[]>()

  beforeAll(async () => {
    sidecarRoot = await mkdtemp(join(tmpdir(), 'arx-web-archive-background-'))
    readyFile = join(sidecarRoot, 'child-hang-ready')
    // The child claims this whole-script replacement and holds its first turn.
    await writeFile(join(sidecarRoot, 'replay.override.json'), JSON.stringify([{ kind: 'hang', readyFile }]))
    await writeFile(
      join(sidecarRoot, 'session.jsonl'),
      '{"type":"session","version":0,"id":"primary","createdAt":0}\n',
    )
    // The parent's one prompted turn replays this recorded text-only call.
    const parentTurnPath = join(sidecarRoot, 'parent-turn.jsonl')
    const [header, ...events] = (await readFile(BASE_FIXTURE, 'utf8')).trimEnd().split('\n')
    if (header === undefined) throw new Error('base replay fixture has no header')
    await writeFile(parentTurnPath, [
      header
        .replace('"id":"{{sessionId}}"', '"id":"recorded-parent-turn"')
        .replace(/"createdAt":\d+/, '"createdAt":1784998084442'),
      ...events,
      '',
    ].join('\n'))
    scaffold = await launchWebScaffold({
      extraOverlayPath: OVERLAY,
      replayFixture: join(sidecarRoot, 'session.jsonl'),
      replayOverride: join(sidecarRoot, 'replay.override.json'),
      replayChildFixtures: [parentTurnPath],
    })
    scaffold.ctx.on('session/event', (session, event) => {
      const list = eventsBySession.get(session.id) ?? []
      list.push(event)
      eventsBySession.set(session.id, list)
    })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)

    const root = scaffold.ctx.agents.roots()[0]
    if (root === undefined) throw new Error('fresh workspace did not publish its parent Agent')
    parent = root
    // The child's first model call claims the primary override and holds.
    const started = await scaffold.ctx.subagents.startContinuable({
      provider: 'spawn',
      label: 'background researcher',
      signal: new AbortController().signal,
      request: { prompt: [{ type: 'text', text: 'Keep researching until stopped.' }], parent },
    })
    childId = started.childId
    await waitFor(() => existsSync(readyFile), 'the held child turn to open')

    const parentSettled = scaffold.whenTurnSettled()
    const parentInput = page.locator('textarea:enabled').first()
    await parentInput.fill('Start a background researcher, then wait.')
    await parentInput.press('Enter')
    expect(await parentSettled).toBe(parent.id)
  }, 120_000)

  afterAll(async () => {
    const failures: unknown[] = []
    await browser?.close().catch((error: unknown) => failures.push(error))
    await scaffold?.close().catch((error: unknown) => failures.push(error))
    if (sidecarRoot !== undefined) {
      await rm(sidecarRoot, { recursive: true, force: true })
        .catch((error: unknown) => failures.push(error))
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'archive background work teardown failed')
  })

  it('stops the continuable child and the due reminder of the session it archives', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-archive-background-work'))
    const created = await scaffold.ctx.tools.execute({
      signal: AbortSignal.timeout(10_000),
      callId: CallId('archive-background-reminder'),
      name: 'schedule_create',
      arguments: { prompt: 'Report what the researcher found.', after_seconds: REMINDER_SECONDS },
      agent: parent,
    })
    if (created.isError) throw new Error(`schedule_create failed: ${JSON.stringify(created.value)}`)
    const dueAt = Date.now() + REMINDER_SECONDS * 1000
    expect(parent.status).toBe('idle')
    expect(liveState(scaffold, childId)).toBe('running')
    const parentMark = eventsBySession.get(parent.id)?.length ?? 0
    const childMark = eventsBySession.get(childId)?.length ?? 0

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

    await expect.poll(() => liveState(scaffold, parent.id), { timeout: 15_000 }).toBe('disposed')
    expect(Date.now()).toBeLessThan(dueAt)
    expect(liveState(scaffold, childId)).toBe('disposed')
    expect([...scaffold.ctx.workspaceRegistry.archivedSessionIds]).toEqual([parent.id])
    // Past the reminder's due time, nothing started a turn in the archived session.
    await new Promise<void>(resolve => setTimeout(resolve, Math.max(0, dueAt - Date.now()) + 2_000))
    expect(liveState(scaffold, parent.id)).toBe('disposed')

    const log = [
      'child after archive:',
      ...projectTail((eventsBySession.get(childId) ?? []).slice(childMark)),
      'parent after archive:',
      ...projectTail((eventsBySession.get(parent.id) ?? []).slice(parentMark)),
    ].join('\n')
    await compareOrRefreshGolden(LOG_EXPECTED, log, MODE)
    expect(tripwire.pageErrors).toEqual([])
  }, 120_000)

  it('keeps the fixture inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['background-log.expected.txt'])
  })
})
