import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {} from '@arx-ai/arx-agent-presets'
import { bootProfile } from './profile-process.ts'

const PROFILE = 'presets-only'
const SHIPPED_ROOT = expect.stringMatching(/agent-presets[\\/]$/) as string

let home: string
let dispose: (() => Promise<void>) | undefined

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'arx-preset-reload-'))
  vi.stubEnv('ARX_HOME', home)
  vi.stubEnv('ARX_TELEMETRY_DISABLED', '')
})

afterEach(async () => {
  await dispose?.()
  dispose = undefined
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

/**
 * The profile's own patch layer: one roster row.
 * @param defaultId - the roster's `default`.
 * @param root - the one configured root.
 * @returns the `cordis.patch.yml` text.
 */
function rosterLayer(defaultId: string, root: string): string {
  return [
    '- insert:',
    '    - id: agent-presets',
    "      name: '@arx-ai/arx-agent-presets'",
    '      config:',
    `        default: ${defaultId}`,
    '        includeUserRoot: false',
    '        roots:',
    `          - path: ${root}`,
    '',
  ].join('\n')
}

/**
 * Poll until `test` holds. The reload arrives through a file watcher.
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
  it('mounts the edited roster config, configured roots after the shipped root', { timeout: 30_000 }, async () => {
    const dir = join(home, 'profiles', PROFILE)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), JSON.stringify({
      name: `arx-profile-${PROFILE}`, private: true, dependencies: {}, arx: { profile: { bundles: [] } },
    }))
    await writeFile(join(dir, 'cordis.patch.yml'), rosterLayer('standard', '/srv/team-presets'))
    const booted = await bootProfile(PROFILE)
    dispose = booted.dispose
    const roster = (): { default: string | undefined; roots: string[] } => {
      const presets = booted.ctx.get('agentPresets')
      return { default: presets?.config.default, roots: presets?.roots.map(root => root.path) ?? [] }
    }
    expect(roster().default).toBe('standard')

    await writeFile(join(dir, 'cordis.patch.yml'), rosterLayer('code', '/srv/other-presets'))

    await eventually(() => roster().default === 'code', 'the edited default never mounted')
    expect(roster()).toEqual({ default: 'code', roots: [SHIPPED_ROOT, '/srv/other-presets'] })
  })
})
