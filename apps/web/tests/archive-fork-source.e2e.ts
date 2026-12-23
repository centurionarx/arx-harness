// Web e2e scenario: archiving a conversation leaves the background subagents
// of its fork alone. The session row menu forks a seeded conversation, the
// fork starts a continuable subagent whose model turn a replay hang entry
// holds open, and the row menu then archives the source. The held child stays
// running, the fork starts another child, and that child's settlement notice
// opens an ordinary turn in the fork.
//
// Replay-binding note: scripts bind by first-call order. The seeded source
// issues no model call, so the held child claims the overridden primary, the
// later child the first derived fixture, and the fork's own turn the second.
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import type { Agent } from '@arx-ai/arx-agent'
import type { SessionEvent, SessionId } from '@arx-ai/arx-session'
import type {} from '@arx-ai/arx-subagent'
import {
  assertFixtureInventory, compareOrRefreshGolden, launchWebScaffold, seedSession, watchConsole, webSnapshotMode,
  type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const SEED = fileURLToPath(new URL('./snapshots/seeded-history/seed.jsonl', import.meta.url))
const TEXT_TURN = fileURLToPath(new URL('./snapshots/live-interactions/session.jsonl', import.meta.url))
const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/archive-fork-source', import.meta.url))
const LOG_EXPECTED = join(SNAPSHOT_DIR, 'fork-log.expected.txt')
const SEED_ID = 'archive-fork-source-web-e2e'
// The fallback title derived from the seeded conversation's first prompt.
const SOURCE_TITLE = 'Use the read tool twice'
const MODE = webSnapshotMode()

/**
 * Project one session's turn boundaries and inbox splices, leaving out the
 * replayed step content, ids, and timestamps.
 * @param events - the session's events in log order.
 * @returns one line per projected event.
 */
function projectTurns(events: readonly SessionEvent[]): string[] {
  return events.flatMap((event) => {
    if (event.type === 'turn/start') return [event.type]
    if (event.type === 'turn/end') return [`turn/end ${JSON.stringify(event.data.reason)}`]
    if (event.type !== 'agent/inbox/spliced') return []
    const data = event.data as { target: string; inserted: { source: { kind: string } }[]; removedCount?: number }
    const inserted = data.inserted.map(message => message.source.kind).join(',')
    return [`agent/inbox/spliced ${data.target}${inserted === '' ? '' : ` inserted=${inserted}`}`
      + (data.removedCount === undefined ? '' : ` removed=${data.removedCount}`)]
  })
}

describe.skipIf(MODE === 'record')('web e2e: archiving a fork source keeps the subagents of the fork', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let sidecarRoot: string
  let readyFile: string
  let sourceId: SessionId
  let tripwire: ReturnType<typeof watchConsole>
  const eventsBySession = new Map<string, SessionEvent[]>()

  beforeAll(async () => {
    sidecarRoot = await mkdtemp(join(tmpdir(), 'arx-web-archive-fork-'))
    readyFile = join(sidecarRoot, 'child-hang-ready')
    await writeFile(join(sidecarRoot, 'replay.override.json'), JSON.stringify([{ kind: 'hang', readyFile }]))
    await writeFile(
      join(sidecarRoot, 'session.jsonl'),
      '{"type":"session","version":0,"id":"primary","createdAt":0}\n',
    )
    const textTurn = await readFile(TEXT_TURN, 'utf8')
    const replayChildFixtures = await Promise.all(['later-child', 'fork-turn'].map(async (name, index) => {
      const path = join(sidecarRoot, `${name}.jsonl`)
      await writeFile(path, textTurn
        .replace('"id":"{{sessionId}}"', `"id":"recorded-${name}"`)
        .replace(/"createdAt":\d+/, `"createdAt":${1784998084442 + index}`))
      return path
    }))
    scaffold = await launchWebScaffold({
      replayFixture: join(sidecarRoot, 'session.jsonl'),
      replayOverride: join(sidecarRoot, 'replay.override.json'),
      replayChildFixtures,
    })
    scaffold.ctx.on('session/event', (session, event) => {
      const list = eventsBySession.get(session.id) ?? []
      list.push(event)
      eventsBySession.set(session.id, list)
    })
    sourceId = await seedSession(scaffold, await readFile(SEED, 'utf8'), SEED_ID)
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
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
    if (failures.length > 1) throw new AggregateError(failures, 'archive fork source teardown failed')
  })

  /**
   * Choose one entry of a session row's action menu.
   * @param title - the exact session title in the row's action label.
   * @param item - the menu entry to choose.
   */
  async function chooseRowAction(title: string, item: string): Promise<void> {
    // An attribute selector: the action of a row that is not hovered is hidden
    // from role queries.
    const actions = page.locator(`button[aria-label="Session actions for ${title}"]`)
    const row = page.locator('[role="treeitem"]').filter({ has: actions })
    await row.waitFor({ timeout: 10_000 })
    // A row that re-renders under a stationary pointer can drop the pending
    // hover, so the gesture repeats until the menu opens.
    await expect.poll(async () => {
      await row.hover()
      return actions.click({ timeout: 1_000 }).then(() => true, () => false)
    }, { timeout: 10_000 }).toBe(true)
    await page.getByRole('menuitem', { name: item }).click()
  }

  /**
   * Start one continuable child of the fork.
   * @param parent - the fork's live Agent.
   * @param label - the child's creation label.
   * @returns the durable child id.
   */
  async function startChild(parent: Agent, label: string): Promise<SessionId> {
    const { childId } = await scaffold.ctx.subagents.startContinuable({
      provider: 'spawn',
      label,
      signal: AbortSignal.timeout(30_000),
      request: { prompt: [{ type: 'text', text: 'Research the topic.' }], parent },
    })
    return childId
  }

  it('keeps a held child running and admits another after the source is archived', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-archive-fork-source'))
    const agents = scaffold.ctx.agents
    await page.locator('[role="treeitem"]').first().click()
    const sourceRow = page.locator('[role="treeitem"]').nth(1)
    await sourceRow.waitFor({ timeout: 10_000 })
    // Opening the cold conversation resumes its Agent, so the archive below
    // tears down a live source.
    await sourceRow.click()
    await expect.poll(() => agents.get(sourceId)?.status, { timeout: 15_000 }).toBe('idle')

    await chooseRowAction(SOURCE_TITLE, 'Fork session')
    const findFork = (): Agent | undefined =>
      agents.list().find(agent => agent.session.header.parentSession === sourceId)
    await expect.poll(() => findFork()?.status, { timeout: 15_000 }).toBe('idle')
    const fork = findFork()!
    expect(fork.session.header.origin).toBeUndefined()
    await page.locator('[role="treeitem"][aria-selected="true"]').filter({ hasText: '(1)' }).waitFor({ timeout: 10_000 })

    const heldChildId = await startChild(fork, 'held researcher')
    await expect.poll(() => existsSync(readyFile), { timeout: 30_000 }).toBe(true)
    const heldMark = eventsBySession.get(heldChildId)?.length ?? 0
    const forkMark = eventsBySession.get(fork.id)?.length ?? 0

    await chooseRowAction(SOURCE_TITLE, 'Archive session')
    await expect.poll(() => agents.get(sourceId), { timeout: 15_000 }).toBeUndefined()
    expect([...scaffold.ctx.workspaceRegistry.archivedSessionIds]).toEqual([sourceId])
    expect(agents.get(heldChildId)?.status).toBe('running')

    const laterChildId = await startChild(fork, 'later researcher')
    // The later child settles first; its notice then opens the fork's turn.
    await expect.poll(
      () => (eventsBySession.get(fork.id) ?? []).slice(forkMark).some(event => event.type === 'turn/end'),
      { timeout: 30_000 },
    ).toBe(true)

    const log = [
      `held child after archive: ${agents.get(heldChildId)?.status ?? 'disposed'}`,
      ...projectTurns((eventsBySession.get(heldChildId) ?? []).slice(heldMark)),
      'later child:',
      ...projectTurns(eventsBySession.get(laterChildId) ?? []),
      'fork after archive:',
      ...projectTurns((eventsBySession.get(fork.id) ?? []).slice(forkMark)),
    ].join('\n')
    await compareOrRefreshGolden(LOG_EXPECTED, log, MODE)
    expect(tripwire.pageErrors).toEqual([])
  }, 120_000)

  it('keeps the fixture inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['fork-log.expected.txt'])
  })
})
