// Web e2e scenario: the /model picker opens from Enter while the command menu
// is closed, and gives focus back to the composer when Escape closes it or a
// model is selected. Keyless: a selection is saved by the Host without a model
// call.
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import {
  assertFixtureInventory, compareOrRefreshGolden, launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/command-picker-focus', import.meta.url))
const FOCUS_EXPECTED = join(SNAPSHOT_DIR, 'focus.expected.md')
const MODE = webSnapshotMode()

describe.skipIf(MODE === 'record')('web e2e: the /model picker and composer focus', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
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

  it('opens on Enter with the menu closed and returns focus on Escape and on selection', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-command-picker-focus'))
    const composer = page.locator('textarea:enabled').last()
    const picker = page.locator('[aria-label="/model options"]')
    const menuRow = page.getByRole('option', { name: /^\/?model\b/ })
    const rows: string[] = []
    /** Record the picker, the focused control, and the draft after one gesture. */
    const record = async (gesture: string): Promise<void> => {
      const focus = await page.evaluate(() => {
        const focused = document.activeElement
        return `${focused?.tagName.toLowerCase() ?? 'none'} ${focused?.getAttribute('aria-label') ?? ''}`.trim()
      })
      rows.push(`${gesture}: picker ${await picker.count() === 0 ? 'closed' : 'open'}, focus ${JSON.stringify(focus)}, draft ${JSON.stringify(await composer.inputValue())}`)
    }
    /** Type /model, close the command menu with Escape, and press Enter on `from`. */
    const openWithMenuClosed = async (from = composer): Promise<void> => {
      await composer.fill('')
      await composer.fill('/model')
      await menuRow.waitFor({ timeout: 15_000 })
      await composer.press('Escape')
      await menuRow.waitFor({ state: 'detached', timeout: 10_000 })
      await from.press('Enter')
      await picker.getByRole('option').first().waitFor({ timeout: 10_000 })
    }

    await openWithMenuClosed()
    await record('Enter with the menu closed')
    await page.keyboard.press('Escape')
    await picker.waitFor({ state: 'detached', timeout: 10_000 })
    await record('Escape')

    await openWithMenuClosed()
    await page.keyboard.press('Enter')
    await picker.waitFor({ state: 'detached', timeout: 10_000 })
    await record('Model selected')

    // Selecting clears the draft, which disables Send: focus must not depend on it.
    await openWithMenuClosed(page.getByRole('button', { name: 'Send message' }))
    await page.keyboard.press('Enter')
    await picker.waitFor({ state: 'detached', timeout: 10_000 })
    await record('Model selected after Enter on Send')
    await compareOrRefreshGolden(FOCUS_EXPECTED, rows.join('\n'), MODE)
    expect(tripwire.pageErrors).toEqual([])
  }, 60_000)

  it('keeps its snapshot inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['focus.expected.md'])
  })
})
