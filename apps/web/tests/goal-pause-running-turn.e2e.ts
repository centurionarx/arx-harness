// Web e2e scenario: pausing a goal from the goal bar in the middle of a turn
// stops that turn. The override-only replay answers the first model call with
// `create_goal` and holds the second call open until it is cancelled. While
// that call is open, the goal bar's pause control is clicked; the goal is
// paused, the turn ends cancelled by the user, no goal round is scheduled,
// and the bar offers resume.
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import type {} from '@arx-ai/arx-goal'
import type { SessionEvent, SessionId } from '@arx-ai/arx-session'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden, launchWebScaffold, watchConsole,
  webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/goal-pause-running-turn', import.meta.url))
// Override-only fixture: replay.override.json replaces the derived script, so
// the deliberately absent session.jsonl is never read.
const FIXTURE = join(SNAPSHOT_DIR, 'session.jsonl')
const OVERRIDE = join(SNAPSHOT_DIR, 'replay.override.json')
const LOG_EXPECTED = join(SNAPSHOT_DIR, 'session-log.expected.txt')
const BAR_EXPECTED = join(SNAPSHOT_DIR, 'paused-bar.expected.md')
const MODE = webSnapshotMode()
const PROMPT = 'Keep the marker file current as a long-running goal.'

/**
 * Project the session log onto the facts the pause must leave: message
 * sources, goal mutations, tool outcomes, and how the turn ended. Message
 * text, timestamps, and the generated goal id are left out.
 * @param events - the session's events in log order.
 * @returns one line per relevant event.
 */
function projectLog(events: readonly SessionEvent[]): string {
  const lines: string[] = []
  let goalId: string | undefined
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
      case 'goal/change':
        if (event.data.operation === 'clear') {
          lines.push('goal/change clear')
          break
        }
        goalId = event.data.goal.id
        lines.push(`goal/change ${event.data.operation} -> ${event.data.goal.phase} revision ${event.data.goal.revision}`)
        break
      case 'tool/call':
        lines.push(`tool/call ${String(data.callId)} ${String(data.name)}`)
        break
      case 'tool/result': {
        const message = data.message as { content: { content: { type: string; text?: string }[]; isError?: boolean; toolCallId: string }[] }
        const result = message.content[0]!
        const raw = result.content.map(part => part.text ?? `[${part.type}]`).join('')
        const text = goalId === undefined ? raw : raw.split(goalId).join('{{goalId}}')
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

describe.skipIf(MODE === 'record')('web e2e: pausing a goal stops the running turn', () => {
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

  it('cancels the turn that created the goal and leaves the goal paused', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-goal-pause-running-turn'))
    const settled = scaffold.whenTurnSettled(60_000)
    const input = page.locator('textarea').first()
    await input.fill(PROMPT)
    await input.press('Enter')

    // The goal exists and the turn has opened the step whose model call stays
    // open until cancellation.
    await expect.poll(() => sessionEvents.filter(event => event.type === 'step/start').length, { timeout: 30_000 }).toBe(2)
    expect(sessionId).toBeDefined()
    const agent = scaffold.ctx.agents.get(sessionId!)!
    expect(agent.status).toBe('running')
    expect(scaffold.ctx.goals.get(agent)).toMatchObject({ phase: 'active', activation: 'armed' })

    const bar = page.locator('[data-goal-bar]')
    await bar.getByRole('button', { name: 'Pause goal' }).click({ timeout: 10_000 })
    // Resume goal renders where Pause goal was, under the resting pointer. Its
    // tooltip opens 500 ms after a mouseenter, and React drops that mouseenter
    // while the action keeps the button disabled, so whether the tooltip opens
    // depends on timing. The golden is the bar without a tooltip: the pointer
    // leaves the bar, which also closes a tooltip that has already opened.
    await page.mouse.move(0, 0)

    expect(await settled).toBe(sessionId)
    await agent.whenIdle()
    await bar.getByRole('button', { name: 'Resume goal' }).waitFor({ timeout: 10_000 })
    // An armed goal would reserve its first round at this idle edge.
    await new Promise(resolve => setTimeout(resolve, 500))

    expect(scaffold.ctx.goals.get(agent)).toMatchObject({ phase: 'paused', activation: 'disarmed', roundsStarted: 0 })
    expect(agent.status).toBe('idle')
    await compareOrRefreshGolden(LOG_EXPECTED, projectLog(sessionEvents), MODE)
    const snapshot = await captureStableAria(page, '[data-goal-bar]', scaffold.workspaceCwd)
    await compareOrRefreshGolden(BAR_EXPECTED, snapshot, MODE)
    expect(tripwire.pageErrors).toEqual([])
  }, 120_000)

  it('keeps the fixture inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['paused-bar.expected.md', 'replay.override.json', 'session-log.expected.txt'])
  })
})
