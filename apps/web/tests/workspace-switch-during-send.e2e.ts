// Keyless browser coverage for a workspace switch that meets a send or another
// draft. The page picks a workspace and presses Enter while the new session is
// still being created; the browser holds both requests and then aborts the
// prompt, so nothing reaches a model. The switch is refused with a notice and
// the content stays in the sending session. A switch to a session that holds
// its own draft leaves both drafts in place, and a moved draft survives a
// reload. A second pick leaves a command that is still running, and its text
// does not come back once the command succeeds.
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import {
  assertFixtureInventory, compareOrRefreshGolden, launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { holdNextApiRequest, newEnglishPage, pasteImage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/workspace-switch-during-send', import.meta.url))
const COMPOSERS_EXPECTED = join(SNAPSHOT_DIR, 'composers.expected.md')
const MODE = webSnapshotMode()

describe.skipIf(MODE === 'record')('web e2e: switching workspace during a send', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    for (const name of ['alpha', 'beta', 'gamma', 'delta', 'epsilon']) {
      const root = join(scaffold.workspaceCwd, name)
      await mkdir(root, { recursive: true })
      await scaffold.ctx.workspaceRegistry.create(root, name)
    }
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('keeps every draft when a switch meets a send or an occupied session', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-workspace-switch-during-send'))
    const input = page.locator('textarea:enabled').first()
    const chip = page.getByRole('button', { name: 'Choose workspace' })
    const images = page.getByRole('button', { name: 'Remove image pixel.png' })
    const alert = page.getByRole('alert')
    const rows: string[] = []
    /** The title of the workspace that owns the open session. */
    const openWorkspace = async (): Promise<string | undefined> => {
      const stored = await page.evaluate(() => localStorage.getItem('arx.sessions.current'))
      const current = stored === null ? undefined : (JSON.parse(stored) as { sessionId?: string }).sessionId
      return scaffold.ctx.workspaceRegistry.list().find(workspace => workspace.sessionIds.some(id => id === current))?.title
    }
    /** Record the open workspace, its composer, and the visible notice after one step. */
    const record = async (step: string): Promise<void> => {
      const notice = await alert.count() === 0 ? 'none' : JSON.stringify(await alert.first().innerText())
      rows.push(`${step}: workspace ${await openWorkspace()}, draft ${JSON.stringify(await input.inputValue())}, images ${await images.count()}, notice ${notice}`)
    }
    const pick = async (name: string): Promise<void> => {
      await chip.click()
      await page.getByRole('menuitem', { name, exact: true }).click()
    }
    /** Open a workspace's blank session from the sidebar, which moves no draft. */
    const openBlank = async (name: string): Promise<void> => {
      // The row of the open session, inserted late at startup, moves the rows below it away from the pointer.
      await page.locator('[role="treeitem"][aria-selected="true"]').waitFor({ timeout: 10_000 })
      // Until the client learns which workspace owns the session, its row is in a temporary Ungrouped group at the end.
      await page.getByRole('treeitem').filter({ hasText: 'Ungrouped' }).waitFor({ state: 'detached', timeout: 10_000 })
      await page.getByRole('treeitem').filter({ hasText: name }).first().hover()
      await page.getByRole('button', { name: `New session in ${name}` }).click()
      await expect.poll(openWorkspace, { timeout: 10_000 }).toBe(name)
      await chip.waitFor({ timeout: 10_000 })
    }

    await input.waitFor({ timeout: 30_000 })
    await openBlank('alpha')
    await input.fill('Look at this')
    await pasteImage(page)
    await expect.poll(() => images.count(), { timeout: 10_000 }).toBe(1)

    const promptHeld = Promise.withResolvers<undefined>(), promptFails = Promise.withResolvers<undefined>()
    await page.route(url => url.pathname === '/api/session.prompt', async (route) => {
      promptHeld.resolve(undefined)
      await promptFails.promise
      await route.abort()
    })
    const create = await holdNextApiRequest(page, 'session.create')
    await pick('beta')
    await create.held
    await input.press('Enter')
    await promptHeld.promise
    create.release()
    await alert.filter({ hasText: 'The workspace did not change' }).waitFor({ timeout: 10_000 })
    await record('Switch refused during a send')

    promptFails.resolve(undefined)
    await expect.poll(() => page.getByRole('button', { name: 'Send message' }).isEnabled(), { timeout: 10_000 }).toBe(true)
    await alert.filter({ hasText: 'The workspace did not change' }).waitFor({ state: 'detached', timeout: 15_000 })
    await record('Send failed')

    await openBlank('beta')
    await input.fill('Beta text')
    await record('Other session with its own draft')
    await openBlank('gamma')
    await input.fill('Gamma text')
    await pick('beta')
    await expect.poll(openWorkspace, { timeout: 10_000 }).toBe('beta')
    await chip.filter({ hasText: 'beta' }).waitFor({ timeout: 10_000 })
    await record('Switch to the occupied session')
    await openBlank('gamma')
    await record('Back in the session that was left')

    await pick('delta')
    await expect.poll(openWorkspace, { timeout: 10_000 }).toBe('delta')
    await expect.poll(() => input.inputValue(), { timeout: 10_000 }).toBe('Gamma text')
    await page.reload({ waitUntil: 'load' })
    await expect.poll(openWorkspace, { timeout: 30_000 }).toBe('delta')
    await expect.poll(() => input.inputValue(), { timeout: 10_000 }).toBe('Gamma text')
    await record('Moved draft after a reload')

    const execute = await holdNextApiRequest(page, 'commands/execute')
    await input.fill('/goal ship it')
    await input.press('Enter')
    await execute.held
    await pick('epsilon')
    await alert.filter({ hasText: 'The workspace did not change' }).waitFor({ timeout: 10_000 })
    await pick('epsilon')
    await expect.poll(openWorkspace, { timeout: 10_000 }).toBe('epsilon')
    await expect.poll(() => input.inputValue(), { timeout: 10_000 }).toBe('')
    await record('Second pick during the same command')
    const executed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/commands/execute')
    execute.release()
    expect((await executed).ok()).toBe(true)
    // The sidebar lists the session under its workspace once the command makes it non-blank.
    const deltaRows = page.getByRole('treeitem').filter({ hasText: 'delta' })
    await expect.poll(() => deltaRows.count(), { timeout: 10_000 }).toBe(2)
    await deltaRows.last().click()
    await expect.poll(openWorkspace, { timeout: 10_000 }).toBe('delta')
    await page.locator('[data-goal-bar]').waitFor({ timeout: 10_000 })
    await record('Back after the command succeeded')
    await compareOrRefreshGolden(COMPOSERS_EXPECTED, rows.join('\n'), MODE)
    expect(tripwire.pageErrors).toEqual([])
  }, 120_000)

  it('keeps its snapshot inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['composers.expected.md'])
  })
})
