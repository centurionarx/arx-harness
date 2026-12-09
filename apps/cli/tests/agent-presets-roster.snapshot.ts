import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {} from '@arx-ai/arx-agent-presets'
import { prepareProfile } from '../src/profile-boot.ts'
import { bootProfile } from './profile-process.ts'

const SHIPPED_ROOT = fileURLToPath(new URL('../config/agent-presets/', import.meta.url))

let home: string | undefined
let dispose: (() => Promise<void>) | undefined

afterEach(async () => {
  await dispose?.()
  dispose = undefined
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
  it('lists the shipped presets first, then a shared root configured in the web profile patch', async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), 'arx-roster-snapshot-')))
    vi.stubEnv('ARX_HOME', home)
    vi.stubEnv('ARX_TELEMETRY_DISABLED', '1')
    const shared = join(home, 'team-presets')
    await writePreset(shared, 'team-review', 'Team review')
    // Claims a shipped id: the shipped root is scanned first, so it keeps the id.
    await writePreset(shared, 'standard', 'Team standard')
    // The shipped `web` profile, with the shared root in its own patch file.
    const profile = prepareProfile('web')
    await writeFile(profile.patchPath, [
      '- id: agent-presets',
      '  config:',
      '    default: standard',
      '    roots:',
      `      - path: ${shared}`,
      '        trust: user',
      '',
    ].join('\n'))
    // Only rows with effects outside this process: a bound port and the rows
    // that wait for it; the browse directory picker replaces the chooser that
    // resolves its interaction from the running host.
    const overlay = join(home, 'no-host.patch.yml')
    await writeFile(overlay, [
      '- id: webserver',
      '  disabled: true',
      '- id: web-runtime',
      '  disabled: true',
      '- id: modules',
      '  disabled: true',
      '- id: connection',
      '  disabled: true',
      '- id: client-hmr',
      '  disabled: true',
      '- id: open-in-app',
      '  disabled: true',
      '- id: directory-picker',
      '  disabled: true',
      '- insert:',
      '    - id: directory-picker-browse',
      "      name: '@arx-ai/arx-host-directory-picker-browse'",
      '',
    ].join('\n'))

    const booted = await bootProfile('web', [overlay])
    dispose = booted.dispose
    const roster = (await booted.ctx.get('agentPresets')?.list() ?? []).map(preset => ({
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
