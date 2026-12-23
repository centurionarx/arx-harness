// Web e2e scenario: a background Bash start settles without terminal-card
// material. Borrow a real background-job fixture and prove the keyed Bash row
// still exposes the recorded command and its acknowledgement.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden,
  launchWebScaffold, seedSession, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const FIXTURE = fileURLToPath(new URL('../../../examples/acp-agent/tests/snapshots/background-job-wake-fanout/session.jsonl', import.meta.url))
const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/bash-background-row', import.meta.url))
const MODE = webSnapshotMode()
const CALL = '[data-chat-call-id="wake-fanout-1"]'

describe.skipIf(MODE === 'record')('web e2e: background Bash row disclosure', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    await seedSession(scaffold, await readFile(FIXTURE, 'utf8'), 'bash-background-row-web-e2e')
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    const rows = page.locator('[role="treeitem"]')
    await rows.first().click({ timeout: 30_000 })
    await rows.nth(1).click({ timeout: 10_000 })
    await page.locator(CALL).waitFor({ timeout: 15_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('expands the row to the command and the job acknowledgement', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-bash-background-row'))
    const row = page.locator(`${CALL} [data-sample="bash"]`)
    expect(await row.getAttribute('aria-expanded')).toBe('false')
    await row.click()
    await page.locator(CALL).getByText('sleep 1; echo WAKE_1', { exact: false }).waitFor()

    const snapshot = await captureStableAria(page, CALL, scaffold.workspaceCwd)
    await compareOrRefreshGolden(join(SNAPSHOT_DIR, 'ui.expected.md'), snapshot, MODE)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 60_000)

  it('keeps its snapshot inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['ui.expected.md'])
  })
})
