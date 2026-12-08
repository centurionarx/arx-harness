import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@arx-ai/cordis'
import type {} from '@arx-ai/arx-agent-presets'
import { createLaunchEnvironmentSnapshot } from '@arx-ai/arx-launch-environment'
import { runProfile } from '../src/profile-boot.ts'

const SHIPPED_ROOT = fileURLToPath(new URL('../config/agent-presets/', import.meta.url))
const PROFILE = 'shared-presets'

let home: string | undefined
let booted: Context | undefined

afterEach(async () => {
  await booted?.fiber.dispose()
  booted = undefined
  // `runProfile` registers anonymous signal handlers on the process; this
  // suite owns the process's only ones, so removing all of them detaches them.
  process.removeAllListeners('SIGTERM')
  process.removeAllListeners('SIGINT')
  vi.unstubAllEnvs()
  if (home !== undefined) await rm(home, { recursive: true, force: true })
  home = undefined
})

/**
 * Write one preset directory.
 * @param root - the preset root.
 * @param id - the preset id, which is its directory name.
 * @param name - the display name in `preset.yml`.
 */
async function writePreset(root: string, id: string, name: string): Promise<void> {
  await mkdir(join(root, id), { recursive: true })
  await writeFile(join(root, id, 'agent.cordis.yml'), '[]\n')
  await writeFile(join(root, id, 'preset.yml'), `name: ${name}\n`)
}

describe('agent-presets roster through the arx launcher', () => {
  it('lists the shipped presets first, then a shared root configured in the profile patch', async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), 'arx-roster-snapshot-')))
    vi.stubEnv('ARX_HOME', home)
    const shared = join(home, 'team-presets')
    await writePreset(shared, 'team-review', 'Team review')
    // Claims a shipped id: the shipped root is scanned first, so it keeps the id.
    await writePreset(shared, 'standard', 'Team standard')
    const dir = join(home, 'profiles', PROFILE)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), JSON.stringify({
      name: `arx-profile-${PROFILE}`, private: true, dependencies: {}, arx: { profile: { bundles: [] } },
    }))
    await writeFile(join(dir, 'cordis.patch.yml'), [
      '- insert:',
      '    - id: agent-presets',
      "      name: '@arx-ai/arx-agent-presets'",
      '      config:',
      '        default: standard',
      '        includeUserRoot: false',
      '        roots:',
      `          - path: ${shared}`,
      '            trust: user',
      '',
    ].join('\n'))

    const { ctx } = await runProfile({
      environment: createLaunchEnvironmentSnapshot([]),
      profile: PROFILE,
      patchFiles: [],
      args: [],
      version: '0.0.0-test',
    })
    booted = ctx
    const roster = (await ctx.get('agentPresets')?.list() ?? []).map(preset => ({
      id: preset.id,
      trust: preset.trust,
      name: preset.name,
      path: preset.path.replace(SHIPPED_ROOT, '{{shipped}}/').replace(shared, '{{shared}}').replaceAll('\\', '/'),
    }))

    expect(roster).toMatchInlineSnapshot(`
      [
        {
          "id": "standard",
          "name": "Standard mode",
          "path": "{{shipped}}/standard/agent.cordis.yml",
          "trust": "system",
        },
        {
          "id": "code",
          "name": "PTC mode",
          "path": "{{shipped}}/code/agent.cordis.yml",
          "trust": "system",
        },
        {
          "id": "minimal",
          "name": "Minimal mode",
          "path": "{{shipped}}/minimal/agent.cordis.yml",
          "trust": "system",
        },
        {
          "id": "cordis",
          "name": "Creator mode",
          "path": "{{shipped}}/cordis/agent.cordis.yml",
          "trust": "system",
        },
        {
          "id": "team-review",
          "name": "Team review",
          "path": "{{shared}}/team-review/agent.cordis.yml",
          "trust": "user",
        },
      ]
    `)
  })
})
