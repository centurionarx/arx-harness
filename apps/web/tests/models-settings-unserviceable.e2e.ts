// Web e2e scenario: the Models settings page over a settings document whose
// stored `llm-pi-ai` routes pass the schema but cannot be served. Each row
// states the adapter's reason, a credential typed where its reference name
// belongs reaches neither the page nor the wire response, and the reason
// leaves the row after the document is corrected.
// Zero model calls: the scenario is settings-domain traffic only.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/models-settings-unserviceable', import.meta.url))
const ROWS_EXPECTED = join(SNAPSHOT_DIR, 'rows.expected.md')
const MODE = webSnapshotMode()

/** A value with the form of a credential, typed where its reference name belongs; assembled so no literal here has that form. */
const MISPLACED = `gsk_${'fixtureValue0'.repeat(4)}`

/**
 * The document on disk.
 * @param baseURL - the `acme` route's endpoint; empty makes the route unserviceable.
 * @returns the YAML text.
 */
function storedDocument(baseURL: string): string {
  return [
    'llm-pi-ai:',
    '  providers:',
    '    acme:',
    '      api: openai-completions',
    `      baseURL: "${baseURL}"`,
    '      models:',
    '        - id: acme-large',
    '    mistral:',
    `      apiKeyEnv: ${MISPLACED}`,
    '',
  ].join('\n')
}

describe('web e2e: Models settings page states why a stored provider cannot be used', () => {
  let harnessHome: string
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  const providerResponses: string[] = []

  beforeAll(async () => {
    harnessHome = await mkdtemp(join(tmpdir(), 'arx-web-e2e-unserviceable-'))
    await writeFile(join(harnessHome, 'settings.yaml'), storedDocument(''))
    scaffold = await launchWebScaffold({ harnessHome })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    page.on('response', (response) => {
      if (!response.url().includes('llm.providers')) return
      void response.text().then((text) => { providerResponses.push(text) })
    })
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
    // The scaffold removes the homes it creates; this one was handed to it.
    if (harnessHome !== undefined) await rm(harnessHome, { recursive: true, force: true })
  })

  it('states the reason in each row and never the misplaced credential', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-models-unserviceable'))
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    await dialog.waitFor({ timeout: 10_000 })
    await dialog.getByRole('button', { name: 'Models' }).click()
    await dialog.getByRole('button', { name: 'Edit acme' }).waitFor({ timeout: 10_000 })
    await dialog.getByText('provider "acme" has an empty baseURL').waitFor({ timeout: 10_000 })
    await dialog.getByText('provider "mistral" apiKeyEnv must be a credential reference name').waitFor({ timeout: 10_000 })
    const snapshot = await captureStableAria(
      page, 'ul:has(button[aria-label="Edit acme"])', scaffold.workspaceCwd,
    )
    await compareOrRefreshGolden(ROWS_EXPECTED, snapshot, MODE)
    expect(await page.content()).not.toContain(MISPLACED)
    await expect.poll(() => providerResponses.length, { timeout: 10_000 }).toBeGreaterThan(0)
    expect(providerResponses.join('\n')).toContain('unserviceableReason')
    expect(providerResponses.join('\n')).not.toContain(MISPLACED)
  }, 60_000)

  it('drops the reason after the document is corrected', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-models-unserviceable-corrected'))
    await writeFile(join(harnessHome, 'settings.yaml'), storedDocument('http://127.0.0.1:9/v1'))
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    await expect.poll(
      () => dialog.getByText('provider "acme" has an empty baseURL').count(), { timeout: 15_000 },
    ).toBe(0)
    expect(await dialog.getByText('provider "mistral" apiKeyEnv must be').count()).toBe(1)
  }, 60_000)

  it('ends with a clean console and exactly the recorded golden', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['rows.expected.md'])
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })
})
