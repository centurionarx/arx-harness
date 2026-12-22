// Web e2e scenario: the Models settings page over a settings document that
// already holds two provider entries the `llm-pi-ai` schema refuses — a
// hand-declared route and a catalog route, each with one field of the wrong
// type. The Host sets both aside at start, so neither is in a layer of the
// redacted settings view: the hand-declared route has no row and the catalog
// route reads as unconfigured. The page names both by their document path in
// a notice, a write that leaves them is refused, and one confirmed removal
// deletes both from the document, after which the same write is accepted. A
// third stored route passes the schema but cannot be served (empty
// `baseURL`): it is not set aside, not listed, and does not block the removal,
// because `llm-pi-ai` judges only the routes a write changes.
// Zero model calls: the scenario is settings-domain traffic only.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden,
  launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/models-settings-set-aside', import.meta.url))
const NOTICE_EXPECTED = join(SNAPSHOT_DIR, 'notice.expected.md')
const CONFIRM_EXPECTED = join(SNAPSHOT_DIR, 'confirm.expected.md')
const MODE = webSnapshotMode()

/**
 * The document on disk before the Host starts: two entries fail the section
 * schema, and `mistral` fails only the adapter's serviceability check.
 */
const STORED_DOCUMENT = [
  'llm-pi-ai:',
  '  providers:',
  '    fixture-gateway:',
  '      api: openai-completions',
  '      baseURL: http://127.0.0.1:9/v1',
  '      models: none',
  '    minimax-cn:',
  '      defaultMaxTokens: many',
  '    mistral:',
  '      baseURL: ""',
  '',
].join('\n')

describe('web e2e: Models settings page names and removes stored entries set aside', () => {
  let harnessHome: string
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    harnessHome = await mkdtemp(join(tmpdir(), 'arx-web-e2e-set-aside-'))
    await writeFile(join(harnessHome, 'settings.yaml'), STORED_DOCUMENT)
    scaffold = await launchWebScaffold({ harnessHome })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
    // The scaffold removes the homes it creates; this one was handed to it.
    if (harnessHome !== undefined) await rm(harnessHome, { recursive: true, force: true })
  })

  it('names both entries by document path although neither has a configured row', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-models-set-aside-notice'))
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    await dialog.waitFor({ timeout: 10_000 })
    await dialog.getByRole('button', { name: 'Models' }).click()
    const notice = dialog.getByRole('group', { name: 'Invalid provider entries' })
    await notice.waitFor({ timeout: 10_000 })
    expect(await notice.getByRole('listitem').allTextContents())
      .toEqual(['llm-pi-ai.providers.fixture-gateway', 'llm-pi-ai.providers.minimax-cn'])
    // Neither entry is a configured provider: no row offers to edit or delete one.
    expect(await dialog.getByRole('button', { name: /^(Edit|Delete) (fixture-gateway|minimax-cn)/ }).count()).toBe(0)
    const snapshot = await captureStableAria(page, '[role="group"][aria-label="Invalid provider entries"]', scaffold.workspaceCwd)
    await compareOrRefreshGolden(NOTICE_EXPECTED, snapshot, MODE)
  }, 60_000)

  it('has every other provider write refused while the entries stay in the document', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-models-set-aside-refused'))
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    const add = dialog.getByRole('button', { name: 'Add provider' })
    await expect.poll(async () => add.isEnabled(), { timeout: 10_000 }).toBe(true)
    await add.click()
    await dialog.getByLabel('Provider', { exact: true }).selectOption('anthropic')
    await dialog.getByRole('button', { name: 'Apply', exact: true }).click()
    // The wire refusal names no entry, which is why the notice has to.
    await dialog.getByText('settings write failed; check the registered schema and provider availability')
      .waitFor({ timeout: 10_000 })
    expect(await readFile(join(harnessHome, 'settings.yaml'), 'utf8')).not.toContain('anthropic')
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  }, 60_000)

  it('removes both entries from the document in one confirmed write beside an unserviceable route', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-models-set-aside-remove'))
    const settingsDialog = page.getByRole('dialog', { name: 'Settings' })
    await settingsDialog.getByRole('button', { name: 'Delete invalid entries', exact: true }).click()
    const confirmDialog = page.getByRole('dialog', { name: 'Delete invalid entries?' })
    await confirmDialog.waitFor({ timeout: 10_000 })
    const snapshot = await captureStableAria(
      page,
      '[role="dialog"][aria-label="Delete invalid entries?"]',
      scaffold.workspaceCwd,
    )
    await compareOrRefreshGolden(CONFIRM_EXPECTED, snapshot, MODE)
    await confirmDialog.getByRole('button', { name: 'Delete invalid entries', exact: true }).click()
    await confirmDialog.waitFor({ state: 'detached', timeout: 10_000 })
    await expect.poll(async () => settingsDialog.getByRole('group', { name: 'Invalid provider entries' }).count(), { timeout: 10_000 }).toBe(0)
    const document = await readFile(join(harnessHome, 'settings.yaml'), 'utf8')
    expect(document).not.toContain('fixture-gateway')
    expect(document).not.toContain('minimax-cn')
    expect(document).toContain('mistral')
  }, 60_000)

  it('accepts the write that was refused before the removal', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-models-set-aside-accepted'))
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    await dialog.getByRole('button', { name: 'Add provider' }).click()
    await dialog.getByLabel('Provider', { exact: true }).selectOption('minimax-cn')
    await dialog.getByRole('button', { name: 'Apply', exact: true }).click()
    await dialog.getByText('Saved minimax-cn.', { exact: true }).waitFor({ timeout: 10_000 })
    expect(await readFile(join(harnessHome, 'settings.yaml'), 'utf8')).toContain('minimax-cn: {}')
  }, 60_000)

  it('ends with a clean console and exactly the recorded goldens', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['notice.expected.md', 'confirm.expected.md'])
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })
})
