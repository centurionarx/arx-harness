import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@arx-ai/cordis'
import type {} from '@arx-ai/arx-agent-presets'
import { createLaunchEnvironmentSnapshot } from '@arx-ai/arx-launch-environment'
import { runProfile } from '../src/profile-boot.ts'

const PROFILE = 'presets-only'

let home: string
let booted: Context | undefined

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'arx-preset-reload-'))
  vi.stubEnv('ARX_HOME', home)
})

afterEach(async () => {
  await booted?.fiber.dispose()
  booted = undefined
  // `runProfile` registers anonymous signal handlers on the process; this
  // process-bound suite owns the only ones, so removing all of them detaches them.
  process.removeAllListeners('SIGTERM')
  process.removeAllListeners('SIGINT')
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

/**
 * The profile's own patch layer: one roster row with the given default.
 * @param defaultId - the roster's `default`.
 * @returns the `cordis.patch.yml` text.
 */
function rosterLayer(defaultId: string): string {
  return [
    '- insert:',
    '    - id: agent-presets',
    "      name: '@arx-ai/arx-agent-presets'",
    '      config:',
    `        default: ${defaultId}`,
    '        includeUserRoot: false',
    '',
  ].join('\n')
}

/**
 * Poll until `test` holds.
 * @param test - the condition.
 * @param message - the failure when it never holds.
 */
async function eventually(test: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!test()) {
    if (Date.now() >= deadline) throw new Error(message)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

describe('agent-presets roster across a live profile reload', () => {
  it('mounts the edited roster config, still beside the shipped root', { timeout: 30_000 }, async () => {
    const dir = join(home, 'profiles', PROFILE)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), JSON.stringify({
      name: `arx-profile-${PROFILE}`, private: true, dependencies: {}, arx: { profile: { bundles: [] } },
    }))
    await writeFile(join(dir, 'cordis.patch.yml'), rosterLayer('standard'))
    const { ctx } = await runProfile({
      environment: createLaunchEnvironmentSnapshot([]),
      profile: PROFILE,
      patchFiles: [],
      args: [],
      version: '0.0.0-test',
    })
    booted = ctx
    const roots = (): string[] => ctx.get('agentPresets')?.roots.map(root => root.path) ?? []
    expect(ctx.get('agentPresets')?.config.default).toBe('standard')

    await writeFile(join(dir, 'cordis.patch.yml'), rosterLayer('code'))

    await eventually(() => ctx.get('agentPresets')?.config.default === 'code', 'the edited default never mounted')
    expect(roots()).toEqual([expect.stringMatching(/agent-presets[\\/]$/)])
  })
})
