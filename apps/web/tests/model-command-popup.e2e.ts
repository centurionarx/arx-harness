// Web e2e scenario: the /model picker opened from the composer follows real
// keyboard focus: Tab and Shift+Tab move focus to the neighbouring control and
// close the picker, and Tab and Escape close it even after a press on plain
// card content moved focus to the page body. No gesture here selects a model, so
// the draft keeps its /model token and no model call happens.
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import {
  assertFixtureInventory, compareOrRefreshGolden,
  launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/model-command-popup', import.meta.url))
const FOCUS_EXPECTED = join(SNAPSHOT_DIR, 'focus.expected.md')
const MODE = webSnapshotMode()
const CARD = '[aria-label="/model options"]'

/**
 * Describe the picker, the focused control and the draft after one gesture.
 * @param page - the assembled app page.
 * @param gesture - the gesture that was just performed.
 * @returns one golden row.
 */
async function focusRow(page: Page, gesture: string): Promise<string> {
  const state = await page.evaluate((card) => {
    const focused = document.activeElement
    return {
      picker: document.querySelector(card) === null ? 'closed' : 'open',
      focus: `${focused?.tagName.toLowerCase() ?? 'none'} ${focused?.getAttribute('aria-label') ?? ''}`.trim(),
      draft: document.querySelector('textarea')?.value ?? '',
    }
  }, CARD)
  return `${gesture}: picker ${state.picker}, focus ${JSON.stringify(state.focus)}, draft ${JSON.stringify(state.draft)}`
}

describe.skipIf(MODE === 'record')('web e2e: keyboard focus in the /model picker', () => {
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

  it('closes on Tab and Shift+Tab, and on Tab and Escape after a press inside the card', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-model-command-popup'))
    const composer = page.locator('textarea:enabled').last()
    const card = page.locator(CARD)
    const search = card.getByRole('textbox', { name: 'Filter options' })
    const rows: string[] = []
    const openPicker = async (): Promise<void> => {
      // The closed picker leaves the token in the draft; typing it again reopens the command menu that Enter picks from.
      await composer.fill('')
      await composer.fill('/model')
      await page.getByRole('option', { name: /^\/?model\b/ }).waitFor({ timeout: 15_000 })
      await composer.press('Enter')
      await card.getByRole('option').first().waitFor({ timeout: 15_000 })
      await expect.poll(() => search.evaluate(node => node === document.activeElement)).toBe(true)
    }

    await openPicker()
    rows.push(await focusRow(page, 'Enter on /model'))
    await page.keyboard.press('Tab')
    rows.push(await focusRow(page, 'Tab'))
    await openPicker()
    await page.keyboard.press('Shift+Tab')
    rows.push(await focusRow(page, 'Shift+Tab'))
    await openPicker()
    // The empty-list text takes the press and moves focus to the page body, so Tab starts outside every card control.
    await search.fill('no such model')
    await card.getByText('No options').click()
    await page.keyboard.press('Tab')
    rows.push(await focusRow(page, 'Tab after a press on the empty-list text'))
    await openPicker()
    // The card's own padding takes the press: no control there accepts focus.
    await card.click({ position: { x: 2, y: 2 } })
    rows.push(await focusRow(page, 'Press on the card edge'))
    await page.keyboard.press('Escape')
    await expect.poll(() => card.count()).toBe(0)
    await compareOrRefreshGolden(FOCUS_EXPECTED, rows.join('\n'), MODE)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 60_000)

  it('keeps its snapshot inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['focus.expected.md'])
  })
})
