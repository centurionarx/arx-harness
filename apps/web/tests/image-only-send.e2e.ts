// Keyless browser coverage for an image-only message through the shipped Web
// composition and real HTTP. The scenario holds the browser's `session.prompt`
// request, so the composer stays between submission and Host acceptance while
// the page types and presses Enter again. The image must reach the Host once,
// before the text that follows it. A first attempt that never reaches the Host
// covers the retained image.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterEach, describe, expect, it, onTestFailed } from 'vitest'
import { deriveReplayScript, parseSessionLog } from '@arx-ai/arx-llm-replay'
import type { SessionEvent } from '@arx-ai/arx-session'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden,
  launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, holdNextApiRequest, newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/image-only-send', import.meta.url))
const IN_FLIGHT_EXPECTED = join(SNAPSHOT_DIR, 'in-flight.expected.md')
const SETTLED_EXPECTED = join(SNAPSHOT_DIR, 'settled.expected.md')
/** Recorded one-call reply reused read-only for both turns. */
const FIXTURE = fileURLToPath(new URL('./snapshots/live-interactions/session.jsonl', import.meta.url))
const MODE = webSnapshotMode()

/** One-pixel PNG that the Host decodes and admits. */
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const QUESTION = 'What does the image show?'

/** Paste the pixel into the composer through the browser's clipboard event. */
async function pasteImage(page: Page): Promise<void> {
  await page.locator('textarea').first().evaluate((element, base64) => {
    const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0))
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File([bytes], 'pixel.png', { type: 'image/png' }))
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  }, PIXEL)
}

/** The content block types of every user-authored message, in log order. */
function userMessages(events: readonly SessionEvent[]): string[][] {
  return events.flatMap(event => event.type === 'user/message' && event.data.source.kind === 'user'
    ? [event.data.content.map(block => block.type)]
    : [])
}

describe.skipIf(MODE === 'record')('web e2e: an image-only send', () => {
  let scaffold: WebScaffold | undefined
  let browser: Browser | undefined
  let overrideDir: string | undefined

  afterEach(async () => {
    await browser?.close()
    browser = undefined
    await scaffold?.close()
    scaffold = undefined
    if (overrideDir !== undefined) await rm(overrideDir, { recursive: true, force: true })
    overrideDir = undefined
  })

  it('delivers the image once and before later text, and keeps it after a failed attempt', async () => {
    overrideDir = await mkdtemp(join(tmpdir(), 'arx-web-image-only-send-'))
    const override = join(overrideDir, 'replay.override.json')
    const reply = deriveReplayScript(parseSessionLog(await readFile(FIXTURE, 'utf8')))[0]!
    await writeFile(override, JSON.stringify([reply, reply]))
    scaffold = await launchWebScaffold({ replayFixture: FIXTURE, replayOverride: override })
    const events: SessionEvent[] = []
    scaffold.ctx.on('session/event', (_session, event: SessionEvent) => { events.push(event) })
    browser = await chromium.launch()
    const page = await newEnglishPage(browser)
    onTestFailed(() => saveFailureShot(page, 'web-e2e-image-only-send'))
    const tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)

    const input = page.locator('textarea').first()
    const pending = page.getByRole('group', { name: 'Pending images' }).getByRole('img', { name: 'pixel.png' })
    const send = page.getByRole('button', { name: 'Send message' })
    await pasteImage(page)
    await expect.poll(() => pending.count(), { timeout: 10_000 }).toBe(1)

    // The first attempt never reaches the Host: the image stays and can be sent again.
    await page.route(url => url.pathname === '/api/session.prompt', route => route.abort(), { times: 1 })
    await input.press('Enter')
    await page.getByRole('alert').first().waitFor({ timeout: 10_000 })
    await expect.poll(() => send.isEnabled(), { timeout: 10_000 }).toBe(true)
    expect(await pending.count()).toBe(1)

    const prompt = await holdNextApiRequest(page, 'session.prompt')
    const imageSettled = scaffold.whenTurnSettled()
    await input.press('Enter')
    await prompt.held
    // Typing and Enter before the Host accepts the image change nothing.
    await input.pressSequentially(QUESTION)
    await input.press('Enter')
    expect(await input.inputValue()).toBe('')
    expect(await send.isDisabled()).toBe(true)
    const inFlight = await captureStableAria(page, '[data-composer-card]', scaffold.workspaceCwd)
    await compareOrRefreshGolden(IN_FLIGHT_EXPECTED, inFlight, MODE)

    prompt.release()
    await imageSettled
    await expect.poll(() => pending.count(), { timeout: 10_000 }).toBe(0)
    const textSettled = scaffold.whenTurnSettled()
    await input.fill(QUESTION)
    await input.press('Enter')
    await textSettled
    expect(userMessages(events)).toEqual([['image'], ['text']])
    const settled = await captureStableAria(page, '[class*="centerCol"]', scaffold.workspaceCwd)
    await compareOrRefreshGolden(SETTLED_EXPECTED, settled, MODE)
    expect(tripwire.pageErrors).toEqual([])
  }, 120_000)

  it('keeps its snapshot inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['in-flight.expected.md', 'settled.expected.md'])
  })
})
