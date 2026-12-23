// Web e2e scenario: which browsers may use the running local harness. The
// other scenarios open pages that already hold access (`newAuthorizedPage`);
// this one drives the access link and the page that asks for it, and checks
// that a caller without access cannot use the API while an approval waits.
import { fileURLToPath } from 'node:url'
import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import type { SessionEvent } from '@arx-ai/arx-session'
// Empty type import: carries the approval package's session-event merge.
import type {} from '@arx-ai/arx-user-approval'
import { fixtureUserPrompts, launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold } from './scaffold.ts'
import {
  connectFreshWorkspace, newEnglishPage, probeFreePort, REPO_ROOT, requireDist, saveFailureShot, waitForReadyLine,
} from './support.ts'

// Recorded by approval-composer.e2e.ts: a turn that waits for one approval.
const FIXTURE = fileURLToPath(new URL('./snapshots/approval-composer/session.jsonl', import.meta.url))

const accessScreen = (page: Page): Promise<string> => page.locator('[data-arx-access]').ariaSnapshot()

describe.skipIf(webSnapshotMode() === 'record')('web e2e: launch access', () => {
  let scaffold: WebScaffold
  let browser: Browser
  /** What the launch reports to the operator; bundle/web-app owns the terminal lines. */
  const notices: string[] = []

  beforeAll(async () => {
    scaffold = await launchWebScaffold({ replayFixture: FIXTURE, paceMs: 15 })
    scaffold.ctx.on('connection/access', (notice) => { notices.push(notice) })
    browser = await chromium.launch()
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('opens the app from the link, and keeps access across a reload and a new tab', async () => {
    const context = await browser.newContext({ locale: 'en-US' })
    const page = await context.newPage()
    onTestFailed(() => saveFailureShot(page, 'web-e2e-launch-access-link'))
    await page.goto(scaffold.accessLink())
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    expect(new URL(page.url()).hash).toBe('')

    await page.reload()
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })

    const tab = await context.newPage()
    await tab.goto(scaffold.baseUrl)
    await tab.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    expect(notices.splice(0)).toEqual(['granted'])
    await context.close()
  }, 120_000)

  it('asks a browser without access for the link, and opens once it is pasted', async () => {
    const context = await browser.newContext({ locale: 'en-US' })
    const page = await context.newPage()
    onTestFailed(() => saveFailureShot(page, 'web-e2e-launch-access-missing'))
    await page.goto(scaffold.baseUrl)
    await expect.poll(() => page.locator('[data-arx-access="missing"]').count(), { timeout: 15_000 }).toBe(1)
    expect(await accessScreen(page)).toMatchInlineSnapshot(`
      "- heading "This browser does not have access" [level=1]
      - status: Each time arx starts, only a browser that opens its access link can use it. Paste the link shown in the terminal where arx is running.
      - text: Access link
      - textbox "Access link"
      - button "Open arx"
      - button "Show a link in the terminal""
    `)

    await page.getByRole('button', { name: 'Show a link in the terminal' }).click()
    await page.getByText('The link is in the terminal where arx is running.').waitFor()
    expect(notices.splice(0)).toEqual(['link-requested'])
    await page.getByRole('textbox', { name: 'Access link' }).fill(scaffold.accessLink())
    await page.getByRole('button', { name: 'Open arx' }).click()
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    expect(await page.locator('[data-arx-access]').count()).toBe(0)
    await context.close()
  }, 120_000)

  it('says that a link was already used, in English and in Portuguese', async () => {
    const used = scaffold.accessLink()
    const first = await browser.newContext()
    await (await first.newPage()).goto(used)
    await expect.poll(async () => (await first.cookies()).length, { timeout: 15_000 }).toBe(1)
    await first.close()

    const screens: Record<string, string> = {}
    for (const locale of ['en-US', 'pt-BR']) {
      const context = await browser.newContext({ locale })
      const page = await context.newPage()
      await page.goto(used)
      await expect.poll(() => page.locator('[data-arx-access="spent"]').count(), { timeout: 15_000 }).toBe(1)
      screens[locale] = await accessScreen(page)
      await context.close()
    }
    expect(screens['en-US']).toMatchInlineSnapshot(`
      "- heading "This browser does not have access" [level=1]
      - status: "This link was already used, and each link works only once. If you did not use it, another program on this computer may have: restart arx to end all access."
      - text: Access link
      - textbox "Access link"
      - button "Open arx"
      - button "Show a link in the terminal""
    `)
    expect(screens['pt-BR']).toMatchInlineSnapshot(`
      "- heading "Este navegador não tem acesso" [level=1]
      - status: "Este link já foi usado, e cada link vale uma só vez. Se não foi você, outro programa deste computador pode ter usado: reinicie o arx para encerrar todos os acessos."
      - text: Link de acesso
      - textbox "Link de acesso"
      - button "Abrir o arx"
      - button "Mostrar um link no terminal""
    `)
  }, 120_000)

  it('leaves a waiting approval to the page with access, and keeps the credential out of the session', async () => {
    const events: SessionEvent[] = []
    scaffold.ctx.on('session/event', (_session, event: SessionEvent) => { events.push(event) })
    const page = await newEnglishPage(browser)
    onTestFailed(() => saveFailureShot(page, 'web-e2e-launch-access-approval'))
    const tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    await page.locator('[aria-label^="Access mode"]').click()
    await page.getByRole('menuitem', { name: 'Read Only' }).click()
    await page.locator('[aria-label="Access mode, current: Read Only"]').waitFor({ timeout: 15_000 })
    const settled = scaffold.whenTurnSettled(60_000)
    const input = page.locator('textarea').first()
    await input.fill(fixtureUserPrompts(await readFile(FIXTURE, 'utf8'))[0]!)
    await input.press('Enter')
    const panel = page.locator('[data-approval-key]')
    await panel.waitFor({ timeout: 60_000 })

    const { cookie } = scaffold.accessHeaders as { cookie: string }
    const statuses = await Promise.all([{}, { cookie }].map(async headers => (await fetch(`${scaffold.baseUrl}/api/respond`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: '{}',
    })).status))
    expect(statuses).toEqual([401, 401])
    const stream = new WebSocket(`${scaffold.baseUrl.replace('http', 'ws')}/api/events.mux`)
    expect(await new Promise((resolve) => {
      stream.onopen = () => { resolve('open') }
      stream.onerror = () => { resolve('refused') }
    })).toBe('refused')
    expect(await panel.count()).toBe(1)
    expect(events.filter(event => event.type === 'approval/decided')).toEqual([])

    await panel.getByRole('button', { name: 'Allow once' }).click()
    await settled
    expect(events.filter(event => event.type === 'approval/decided')).toHaveLength(1)

    // Compared as booleans, so a failure never prints a value.
    const recorded = JSON.stringify(events)
    const secrets = [
      cookie.split('=')[1]!, scaffold.accessHeaders['x-arx-access']!, scaffold.accessLink().split('#access=')[1]!,
    ]
    expect(secrets.map(value => recorded.includes(value))).toEqual([false, false, false])
    expect(secrets.map(value => Object.values(process.env).some(entry => entry?.includes(value)))).toEqual([false, false, false])
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 180_000)

  it('asks an open tab for the new link when arx restarts, and keeps the application under it', async () => {
    requireDist()
    const home = await mkdtemp(join(tmpdir(), 'arx-web-e2e-restart-'))
    const port = await probeFreePort()
    const launch = (): ChildProcess => spawn(
      process.execPath,
      [join(REPO_ROOT, 'apps/cli/lib/bin.js'), 'web', '--no-open', '--port', String(port)],
      { cwd: home, env: { ...process.env, ARX_HOME: join(home, '.arx'), DEEPSEEK_API_KEY: 'keyless-restart-no-call' } },
    )
    const context = await browser.newContext({ locale: 'en-US' })
    let child = launch()
    try {
      const page = await context.newPage()
      onTestFailed(() => saveFailureShot(page, 'web-e2e-launch-access-restart'))
      await page.goto(await waitForReadyLine(child))
      await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
      const kept = await page.evaluateHandle(() => document.querySelector('[class*="frame"]'))

      const dialog = page.getByRole('dialog', { name: 'This browser does not have access' })
      const restart = async (): Promise<string> => {
        const stopped = once(child, 'exit')
        child.kill('SIGTERM')
        await stopped
        child = launch()
        const link = await waitForReadyLine(child)
        await dialog.waitFor({ timeout: 30_000 })
        expect(await dialog.evaluate(element => element.matches(':modal'))).toBe(true)
        return link
      }
      const resumed = async (give: () => Promise<void>): Promise<void> => {
        const connected = page.waitForResponse(response => (
          response.url().endsWith('/api/host.describe') && response.status() === 200
        ), { timeout: 30_000 })
        await give()
        await dialog.waitFor({ state: 'detached' })
        await connected
      }

      const pasted = await restart()
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
      await expect.poll(() => dialog.isVisible(), { timeout: 5_000 }).toBe(true)
      await resumed(async () => {
        await dialog.getByRole('textbox', { name: 'Access link' }).fill(pasted)
        await dialog.getByRole('button', { name: 'Open arx' }).click()
      })

      // The same tab asks again after another restart, and also takes the link from its address bar.
      const opened = await restart()
      await resumed(async () => { await page.goto(opened) })
      expect(new URL(page.url()).hash).toBe('')
      expect(await kept.evaluate(element => element?.isConnected)).toBe(true)
    } finally {
      await context.close()
      if (child.exitCode === null) {
        const stopped = once(child, 'exit')
        child.kill('SIGTERM')
        await stopped
      }
      await rm(home, { recursive: true, force: true })
    }
  }, 180_000)
})
