// Web e2e scenario: a Host model selection that lands while a session's
// history is still loading reaches the composer, in either order of the live
// frame and the history answer, which travel on different connections
// (packages/client/runtime/README.md, buffered selection decision and late
// live selection decision). Before those rules the picker kept the old model
// until some unrelated refresh.
//
// The scenario holds the browser's `session.history` request, makes the
// selection through the real Host API while it is held, and only then
// releases the request, so the window the Host returns contains the
// selection. It runs once per order. In the first order the page dispatches
// the frame while the request is held, so the client buffers it and the
// notification after stitching is the only path that can update the picker.
// In the second a WebSocket route keeps the frame until the window is
// installed and the session is open, so the client receives it as an overlap
// of a window it already shows, and the first-live-copy notification is the
// only path. A Host selection also saves the default model, and a settings
// change reloads every picker; the default already names the picked model
// here, so that save changes nothing. No picker gesture, reload or model call
// can supply the update.
//
// Keyless in every mode, with no recording of its own: the cold seed is the
// seeded-history recording (its turn ran on DeepSeek V4 Flash, the route a
// fixture-less scaffold publishes), and the second model is an unreachable
// gateway declared in settings, as in declared-reasoning. No model call
// happens; record mode has nothing to record, so the suite skips it.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Browser, Page, WebSocketRoute } from 'playwright'
import { chromium } from 'playwright'
import { settingsNamespace } from '@arx-ai/arx-settings'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import type { SessionId } from '@arx-ai/arx-session'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden,
  launchWebScaffold, seedSession, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { holdNextApiRequest, newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/model-selection-during-open', import.meta.url))
const TRIGGER_EXPECTED = fileURLToPath(new URL('./snapshots/model-selection-during-open/trigger.expected.md', import.meta.url))
/** Recorded cold seed reused read-only; its turn selected DeepSeek V4 Flash. */
const SEED = fileURLToPath(new URL('./snapshots/seeded-history/seed.jsonl', import.meta.url))
const MODE = webSnapshotMode()
const SEED_ID = 'model-selection-during-open-web-e2e'

/** Where the live `model/selection` frame reaches the client relative to the history window that contains it. */
type FrameOrder = 'before the window' | 'after the window'

/** The page global that counts dispatched selection frames. */
interface FrameCounter { arxSelectionFrames: number }

describe.skipIf(MODE === 'record')('web e2e: a Host model selection during a session open reaches the composer', () => {
  describe.each<FrameOrder>(['before the window', 'after the window'])('with the live frame delivered %s', (order) => {
    let scaffold: WebScaffold
    let browser: Browser
    let page: Page
    let tripwire: ReturnType<typeof watchConsole>
    let sessionId: SessionId
    const liveSelection = Promise.withResolvers<undefined>()
    /** Selection frames the route keeps from the page until the window is installed. */
    const heldFrames: string[] = []
    let downlink: WebSocketRoute | undefined

    beforeAll(async () => {
      scaffold = await launchWebScaffold({})
      await scaffold.ctx.settings.update(settingsNamespace('llm-pi-ai'), {
        providers: {
          'acme-gateway': {
            displayName: 'Acme Gateway',
            api: 'openai-completions',
            baseURL: 'https://gateway.acme.example/v1',
            models: [{ id: 'acme-think', name: 'Acme Think' }],
          },
        },
      })
      sessionId = await seedSession(scaffold, await readFile(SEED, 'utf8'), SEED_ID)
      browser = await chromium.launch()
      page = await newEnglishPage(browser)
      tripwire = watchConsole(page)
      // Count selection frames as the page dispatches them, so the first order can prove the client received its frame.
      // This depends on Playwright's routed WebSocket calling `dispatchEvent` from page JavaScript; a native socket does
      // not, and then the count stays 0 and the first order times out.
      await page.addInitScript(() => {
        const dispatch = Object.getOwnPropertyDescriptor(EventTarget.prototype, 'dispatchEvent')?.value as (this: EventTarget, event: Event) => boolean
        const scope = window as unknown as FrameCounter
        scope.arxSelectionFrames = 0
        EventTarget.prototype.dispatchEvent = function (event) {
          if (event instanceof MessageEvent && typeof event.data === 'string' && event.data.includes('"model/selection"')) scope.arxSelectionFrames++
          return dispatch.call(this, event)
        }
      })
      // The session downlink opens at boot: route it from the start to see, and in the second order hold, the selection frame.
      await page.routeWebSocket(url => url.pathname === '/api/events.mux', (socket) => {
        downlink = socket
        const server = socket.connectToServer()
        server.onMessage((message) => {
          if (typeof message === 'string' && message.includes('"model/selection"')) {
            liveSelection.resolve(undefined)
            if (order === 'after the window') {
              heldFrames.push(message)
              return
            }
          }
          socket.send(message)
        })
      })
      await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
      await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    }, 120_000)

    afterAll(async () => {
      await browser?.close()
      await scaffold?.close()
    })

    it('refreshes the model trigger after a selection that the held history window already contains', async () => {
      onTestFailed(() => saveFailureShot(page, `web-e2e-model-selection-during-open-${order.replaceAll(' ', '-')}`))
      // The saved default already names the model the Host selection picks, so its own default save is a no-op.
      await scaffold.ctx.agentDefaultModel.saveSelection({ provider: 'acme-gateway', model: 'acme-think' })
      const history = await holdNextApiRequest(page, 'session.history')
      // The sidebar tree collapses workspace groups by default: expand the group, then open the seeded session.
      const groupRow = page.locator('[role="treeitem"]').first()
      await groupRow.waitFor({ timeout: 15_000 })
      await groupRow.click()
      const sessionRow = page.locator('[role="treeitem"]').nth(1)
      await sessionRow.waitFor({ timeout: 10_000 })
      await sessionRow.click()
      await history.held
      // The picker reads the Host selection on its own; it shows the seed's model before the selection changes.
      const trigger = page.getByRole('button', { name: /^Select model/ })
      await expect.poll(() => trigger.getAttribute('aria-label'), { timeout: 15_000 }).toContain('DeepSeek-V4-Flash')

      const response = await scaffold.ctx.apiProxy.sessions.selectModel({
        rpcId: 'model-selection-during-open' as never,
        payload: { sessionId, provider: 'acme-gateway', model: 'acme-think' },
      })
      expect(response.result.ok).toBe(true)
      await liveSelection.promise
      const pageFrames = (): Promise<number> => page.evaluate(() => (window as unknown as FrameCounter).arxSelectionFrames)
      if (order === 'before the window') await expect.poll(pageFrames, { timeout: 10_000 }).toBe(1)
      // The open is still waiting for history, so the live frame is buffered or held, not shown.
      expect(await trigger.getAttribute('aria-label')).toContain('DeepSeek-V4-Flash')

      history.release()
      await expect.poll(() => page.getByText('DONE', { exact: true }).count(), { timeout: 15_000 }).toBe(1)
      if (order === 'after the window') {
        // The installed window already contains the selection and no live copy has arrived, so nothing refreshes the picker yet.
        expect(await trigger.getAttribute('aria-label')).toContain('DeepSeek-V4-Flash')
        expect(heldFrames).toHaveLength(1)
        expect(await pageFrames()).toBe(0)
        for (const frame of heldFrames.splice(0)) downlink?.send(frame)
      }
      await expect.poll(() => trigger.getAttribute('aria-label'), { timeout: 10_000 }).toContain('Acme Think')
      expect(await page.getByRole('menu').count()).toBe(0)
      const snapshot = await captureStableAria(page, 'button[aria-label^="Select model"]', scaffold.workspaceCwd)
      await compareOrRefreshGolden(TRIGGER_EXPECTED, snapshot, MODE)
      expect(tripwire.pageErrors).toEqual([])
    }, 60_000)
  })

  it('keeps its snapshot inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['trigger.expected.md'])
  })
})
