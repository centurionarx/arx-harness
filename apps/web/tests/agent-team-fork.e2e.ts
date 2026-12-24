// Web e2e scenario: a conversation forked from another leads its own Agent
// Team. The branch action under a message forks a seeded conversation, the fork
// records one Team task, and the Team action in the conversation header shows
// it. No model call is issued.
import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import type { Agent } from '@arx-ai/arx-agent'
import type {} from '@arx-ai/arx-experimental-agent-team'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden, launchWebScaffold, seedSession, watchConsole,
  webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const SEED = fileURLToPath(new URL('./snapshots/seeded-history/seed.jsonl', import.meta.url))
const OVERLAY = fileURLToPath(new URL('../../../examples/web-agent-team/cordis.yml', import.meta.url))
const EXPERIMENTAL_PACKAGES = fileURLToPath(new URL('../../../packages/experimental', import.meta.url))
const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/agent-team-fork', import.meta.url))
const MODE = webSnapshotMode()

describe.skipIf(MODE === 'record')('web e2e: a forked conversation shows its own Agent Team', () => {
  let harnessHome: string
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    // The overlay's packages are private and absent from the shipped install,
    // so the profile links them the way an operator's own profile would.
    harnessHome = await mkdtemp(join(tmpdir(), 'arx-web-agent-team-'))
    const modules = join(harnessHome, 'profiles', 'scaffold', 'node_modules', '@arx-ai')
    await mkdir(modules, { recursive: true })
    for (const name of ['agent-team', 'tool-agent-team', 'client-ui-agent-team']) {
      await symlink(join(EXPERIMENTAL_PACKAGES, name), join(modules, `arx-experimental-${name}`), 'junction')
    }
    scaffold = await launchWebScaffold({ extraOverlayPath: OVERLAY, harnessHome })
    await seedSession(scaffold, await readFile(SEED, 'utf8'), 'agent-team-fork-web-e2e')
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    const failures: unknown[] = []
    await browser?.close().catch((error: unknown) => failures.push(error))
    await scaffold?.close().catch((error: unknown) => failures.push(error))
    if (harnessHome !== undefined) {
      await rm(harnessHome, { recursive: true, force: true })
        .catch((error: unknown) => failures.push(error))
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'agent team fork teardown failed')
  })

  it('shows the Team action in the fork', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-agent-team-fork'))
    await page.locator('[role="treeitem"]').first().click()
    await page.locator('[role="treeitem"]').nth(1).click()
    await page.getByRole('button', { name: 'Branch into a new conversation' }).last().click()
    const findFork = (): Agent | undefined =>
      scaffold.ctx.agents.list().find(agent => agent.session.header.parentSession !== undefined)
    await expect.poll(() => findFork()?.status, { timeout: 15_000 }).toBe('idle')
    await page.locator('[role="treeitem"][aria-selected="true"]').filter({ hasText: '(1)' }).waitFor({ timeout: 10_000 })

    await scaffold.ctx.agentTeams.createTask(findFork()!, {
      subject: 'Check the fork', description: 'Recorded by the forked conversation.',
    })
    const trigger = page.getByRole('button', { name: /1 task/u })
    await trigger.click({ timeout: 10_000 })
    await compareOrRefreshGolden(
      join(SNAPSHOT_DIR, 'team.expected.md'),
      await captureStableAria(page, '[class*="root"]:has(> button[aria-expanded="true"])', scaffold.workspaceCwd),
      MODE,
    )
    expect(tripwire.pageErrors).toEqual([])
  }, 60_000)

  it('keeps the fixture inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['team.expected.md'])
  })
})
