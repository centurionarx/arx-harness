// Shared plumbing for the web smoke tests (dist location, free port, failure shots).
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, BrowserContext, BrowserContextOptions, Page } from 'playwright'

/** The built page under test; `pnpm run test:web` rebuilds it before running. */
export const DIST_INDEX = fileURLToPath(new URL('../dist/index.html', import.meta.url))

export const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))

/** One launch's access, redeemed over its real exchange endpoint. */
export interface LaunchGrant {
  /** Origin the browser opens. */
  readonly origin: string
  readonly cookie: { readonly name: string; readonly value: string }
  /** Page key the browser half reads from `localStorage`. */
  readonly key: string
  /** Both halves as headers, for a scenario that calls `/api` without a page. */
  readonly headers: Readonly<Record<string, string>>
}

/**
 * Redeem an access link the way the page does.
 * @param link - link printed or built by the launch, with the code in its fragment.
 * @param origin - origin the browser opens; defaults to the link's own.
 * @returns the credential for API calls and {@link holdAccess}.
 */
export async function redeemAccess(link: string, origin = new URL(link).origin): Promise<LaunchGrant> {
  const url = new URL(link)
  const response = await fetch(new URL('/api/access', url), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: url.hash.slice('#access='.length) }),
  })
  if (!response.ok) throw new Error(`access link refused with HTTP ${response.status}`)
  const { key } = await response.json() as { key: string }
  const pair = response.headers.get('set-cookie')!.split(';')[0]!
  const [name, value] = pair.split('=') as [string, string]
  return { origin, key, cookie: { name, value }, headers: { cookie: pair, 'x-arx-access': key } }
}

const grants: LaunchGrant[] = []
const contexts = new Set<BrowserContext>()

async function install(context: BrowserContext, grant: LaunchGrant): Promise<void> {
  await context.addCookies([{ ...grant.cookie, url: grant.origin, httpOnly: true, sameSite: 'Strict' }])
  await context.addInitScript(({ origin, key }) => {
    if (location.origin === origin) localStorage.setItem('arx.access', key)
  }, { origin: grant.origin, key: grant.key })
}

/**
 * Give every page opened by {@link newAuthorizedPage}, now or later, access to one launch.
 * @param grant - redeemed credential of a running launch.
 */
export async function holdAccess(grant: LaunchGrant): Promise<void> {
  grants.push(grant)
  for (const context of contexts) await install(context, grant)
}

/**
 * Open a page in its own context that already holds access to the launches of
 * this test file, as a browser does after opening the access link. The link
 * itself is covered by launch-access.e2e.ts.
 * @param browser - Playwright browser owning the page.
 * @param options - context options.
 * @returns the page.
 */
export async function newAuthorizedPage(browser: Browser, options?: BrowserContextOptions): Promise<Page> {
  const page = await browser.newPage(options)
  const context = page.context()
  contexts.add(context)
  context.once('close', () => { contexts.delete(context) })
  for (const grant of grants) await install(context, grant)
  return page
}

/**
 * Open the standard browser-test page advertising English before client boot.
 * This keeps role locators and goldens deterministic while leaving the Host
 * settings document free to override the provisional browser-derived locale.
 * @param browser - Playwright browser owning the page.
 * @param height - Viewport height; width is fixed to the lane baseline.
 * @returns the initialized page.
 */
export async function newEnglishPage(browser: Browser, height = 1000): Promise<Page> {
  return await newAuthorizedPage(browser, { viewport: { width: 1680, height }, locale: 'en-US' })
}

/**
 * Wait for the line that a spawned `arx web` prints when it is ready.
 * @param child - the spawned process, with piped output.
 * @returns the access link.
 */
export function waitForReadyLine(child: ChildProcess): Promise<string> {
  return new Promise((resolveReady, reject) => {
    let out = ''
    const timer = setTimeout(() => { reject(new Error(`arx web not ready in 90s; output:\n${out}`)) }, 90_000)
    const onData = (chunk: Buffer): void => {
      out += chunk.toString()
      const match = /arx web: (http:\/\/[^\s]+)/.exec(out)
      if (match?.[1] !== undefined) {
        clearTimeout(timer)
        resolveReady(match[1])
      }
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`arx web exited early (code ${code}); output:\n${out}`))
    })
  })
}

/** Fail loud on a stale checkout instead of testing yesterday's bundle. */
export function requireDist(): void {
  if (!existsSync(DIST_INDEX)) {
    throw new Error('web app dist not built — run `pnpm run build` from the repository root (`pnpm run test:web` does this first)')
  }
}

/** OS-assigned free port, released before use (the spawned `arx web` needs a concrete --port). */
export function probeFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      if (address === null || typeof address === 'string') {
        probe.close(() => { reject(new Error('port probe returned no address')) })
        return
      }
      probe.close(() => { resolvePort(address.port) })
    })
  })
}

/**
 * Drive the hero's workspace picker through the composed directory dialog
 * until the live composer unlocks. A fresh world has no Workspace, so the boot
 * lands in the Workspace-trigger view state (startup auto-selection has nothing to
 * select); every scenario that types into the composer must connect one
 * first. With nothing to list, activating the textarea raises the dialog directly —
 * adding a workspace is the picker's only entry. The directory is staged here
 * and adopted through the path editor, which is idempotent across the repeated
 * connects a scenario may make; creating a folder from inside the dialog (the
 * product's other half of the same route) is covered by
 * workspace-management.e2e.ts. The default name 'workspace' keeps the session
 * header cwd at <root>/workspace, the materialization proof several scenarios
 * assert.
 * @param page - the page under test.
 * @param root - host directory the workspace folder is staged in (the scaffold's `workspaceCwd`).
 * @param name - folder name staged and adopted as the workspace.
 */
export async function connectFreshWorkspace(page: Page, root: string, name = 'workspace'): Promise<void> {
  mkdirSync(join(root, name), { recursive: true })
  await page.getByRole('textbox', { name: 'Choose workspace' }).click()
  const dialog = page.getByRole('dialog', { name: 'Select Workspace Directory' })
  await dialog.waitFor({ timeout: 10_000 })
  await dialog.getByRole('button', { name: 'Edit path' }).click()
  const pathInput = dialog.getByRole('textbox', { name: 'Edit path' })
  await pathInput.fill(join(root, name))
  await pathInput.press('Enter')
  await dialog.getByRole('button', { name: 'Open', exact: true }).click()
  // The pick connected the workspace: the blank session's live composer
  // replaces the locked placeholder and enables.
  await page.locator('textarea:enabled[placeholder="Describe what you want to build"]')
    .waitFor({ timeout: 15_000 })
}

/** One-pixel PNG that the Host decodes and admits. */
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

/**
 * Paste the one-pixel image `pixel.png` into the composer through the browser's clipboard event.
 * @param page - the page whose first textarea is the composer.
 */
export async function pasteImage(page: Page): Promise<void> {
  await page.locator('textarea').first().evaluate((element, base64) => {
    const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0))
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File([bytes], 'pixel.png', { type: 'image/png' }))
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  }, PIXEL)
}

/** A browser RPC request held before it reaches the Host; see {@link holdNextApiRequest}. */
export interface HeldApiRequest {
  /** Resolves once the browser has sent the request and the hold intercepted it. */
  readonly held: Promise<void>
  /** Send the held request on to the Host, which answers with its state at this moment. */
  release(): void
}

/**
 * Hold the page's next request to `/api/<method>` before it leaves the browser, so a scenario can change Host state while
 * the client waits for that answer (for example a history read during a session open). Only the first matching
 * request is held; later ones go to the page's other routes, or to the Host. The Host first sees the request at
 * {@link HeldApiRequest.release}. The route stays registered: removing a page's last route can lose requests
 * (see README.md).
 * @param page - the page whose request is held; install the hold before the action that sends the request.
 * @param method - the RPC method name, such as `session.history`.
 * @returns the hold's arrival signal and release.
 */
export async function holdNextApiRequest(page: Page, method: string): Promise<HeldApiRequest> {
  const held = Promise.withResolvers<undefined>(), released = Promise.withResolvers<undefined>()
  let claimed = false
  await page.route(url => url.pathname === '/api/' + method, async (route) => {
    if (claimed) {
      await route.fallback()
      return
    }
    claimed = true
    held.resolve(undefined)
    await released.promise
    await route.continue()
  })
  return { held: held.promise, release: () => { released.resolve(undefined) } }
}

/** Failure evidence goes to the gitignored .artifacts/ (repo convention). */
export async function saveFailureShot(page: Page, name: string): Promise<void> {
  const dir = fileURLToPath(new URL('../../../.artifacts', import.meta.url))
  mkdirSync(dir, { recursive: true })
  try {
    await page.screenshot({ path: `${dir}/${name}.png`, fullPage: true })
  } catch {
    // Best-effort evidence: a dead page/browser at failure time must not mask the real assertion error.
  }
}

/**
 * The conversation engine's Context key format, restated here rather than
 * imported: these specs live in the Host compiler aggregate, which must not
 * reach the Client plane. The engine's own copy is
 * `conversationContextKey` in arx-client-runtime; a drift between them makes
 * the key miss its rendered node, so the assertion fails loudly.
 * @param kind - Definition kind.
 * @param id - Definition-local business identity.
 * @returns the engine-owned Context key.
 */
export function conversationContextKey(kind: string, id: string): string {
  return `${kind.length}:${kind}${id}`
}
