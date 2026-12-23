import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { composeEntries } from '@arx-ai/arx-app-boot'
import type { PatchOptions } from '@arx-ai/cordis-plugin-include'
import { interpolate } from '@arx-ai/cordis-plugin-loader'
import { composeProfile, profilePatchStack, resolveAgentPresetsPatch } from '../src/profile-boot.ts'

const SHIPPED_ROOT = { path: expect.stringMatching(/agent-presets[\\/]$/) as string, trust: 'system' }
const TEAM_ROOT = { path: '/srv/team-presets', trust: 'user' }

let home: string

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'arx-preset-roots-'))
  vi.stubEnv('ARX_HOME', home)
  vi.stubEnv('ARX_TELEMETRY_DISABLED', '')
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

/**
 * The roster config a patch stack mounts.
 * @param patches - the patch stack over the empty root config.
 * @returns the `agent-presets` row config.
 */
function roster(patches: PatchOptions[]): Record<string, unknown> {
  return composeEntries([patches]).find(entry => entry.id === 'agent-presets')?.config as Record<string, unknown>
}

describe('shipped preset root at boot', () => {
  it('keeps a root the profile patch configures, after the shipped root', async () => {
    composeProfile('web', []) // materializes the profile from its shipped template
    await writeFile(join(home, 'profiles', 'web', 'cordis.patch.yml'), [
      '- id: agent-presets',
      '  config:',
      '    default: standard',
      '    roots:',
      '      - path: /srv/team-presets',
      '        trust: user',
      '',
    ].join('\n'))
    const composed = composeProfile('web', [])

    const mounted = roster(profilePatchStack(composed, composed.profile.patches, composed.homePatches))

    expect(mounted['roots']).toEqual([SHIPPED_ROOT, TEAM_ROOT])
  })

  it('follows a live user edit of the roster instead of restoring the boot-time config', () => {
    const composed = composeProfile('web', [])
    const edit: PatchOptions = { id: 'agent-presets', config: { default: 'code', roots: [TEAM_ROOT] } }

    const mounted = roster(profilePatchStack(composed, [edit], []))

    expect(mounted).toMatchObject({ default: 'code', roots: [SHIPPED_ROOT, TEAM_ROOT] })
  })

  // Premise: the shipped `web` bundles configure no roster root of their own.
  it('adds the shipped root alone when no layer configures roots', () => {
    const composed = composeProfile('web', [])

    expect(roster(profilePatchStack(composed, [], []))['roots']).toEqual([SHIPPED_ROOT])
  })

  it.each([0, 1, 2, 3])('keeps a root configured in layer %i (bundle, profile, home, overlay)', (position) => {
    const row: PatchOptions = { insert: [{ id: 'agent-presets', name: 'x', config: { default: 'standard' } }] }
    const configured: PatchOptions = { id: 'agent-presets', config: { default: 'standard', roots: [TEAM_ROOT] } }
    const layers: PatchOptions[][] = [[row], [], [], []]
    layers[position]?.push(configured)

    expect(resolveAgentPresetsPatch(layers, '/shipped')?.config)
      .toEqual({ default: 'standard', roots: [{ path: '/shipped', trust: 'system' }, TEAM_ROOT] })
  })

  it('prepends the shipped root to a !!js roots expression', () => {
    const row: PatchOptions = {
      insert: [{ id: 'agent-presets', name: 'x', config: { default: 'standard', roots: { __jsExpr: 'shared' } } }],
    }
    const config: unknown = resolveAgentPresetsPatch([[row]], '/shipped')?.config
    const shared = [{ path: '/srv/team-presets', trust: 'user' }]

    expect(interpolate({ shared }, config)).toEqual({
      default: 'standard',
      roots: [{ path: '/shipped', trust: 'system' }, ...shared],
    })
  })

  it('evaluates !!js expressions nested in a literal roots list, after the shipped root', () => {
    const row: PatchOptions = {
      insert: [{
        id: 'agent-presets', name: 'x',
        config: { roots: [{ path: { __jsExpr: 'team' }, trust: 'user' }, { __jsExpr: 'extra' }] },
      }],
    }
    const config: unknown = resolveAgentPresetsPatch([[row]], '/shipped')?.config

    expect(interpolate({ team: '/srv/team-presets', extra: { path: '/srv/extra', trust: 'user' } }, config)).toEqual({
      roots: [{ path: '/shipped', trust: 'system' }, TEAM_ROOT, { path: '/srv/extra', trust: 'user' }],
    })
  })

  it('fails when a !!js roots expression evaluates to a value that is not a list', () => {
    const row: PatchOptions = {
      insert: [{ id: 'agent-presets', name: 'x', config: { roots: { __jsExpr: 'shared' } } }],
    }
    const config: unknown = resolveAgentPresetsPatch([[row]], '/shipped')?.config

    expect(() => { interpolate({ shared: { path: '/srv/team-presets' } }, config) }).toThrow(TypeError)
  })

  it.each(['shared // team roots', 'shared;'])('keeps the !!js roots expression %j valid', (expression) => {
    const row: PatchOptions = {
      insert: [{ id: 'agent-presets', name: 'x', config: { roots: { __jsExpr: expression } } }],
    }
    const config: unknown = resolveAgentPresetsPatch([[row]], '/shipped')?.config

    expect(interpolate({ shared: [TEAM_ROOT] }, config))
      .toEqual({ roots: [{ path: '/shipped', trust: 'system' }, TEAM_ROOT] })
  })

  it.each([undefined, null])('counts a !!js roots expression that yields %s as an empty list', (shared) => {
    const row: PatchOptions = {
      insert: [{ id: 'agent-presets', name: 'x', config: { roots: { __jsExpr: 'shared' } } }],
    }
    const config: unknown = resolveAgentPresetsPatch([[row]], '/shipped')?.config

    expect(interpolate({ shared }, config)).toEqual({ roots: [{ path: '/shipped', trust: 'system' }] })
  })

  it.each([
    ['roots of its own', { default: 'code', roots: [TEAM_ROOT] }, { default: 'code' }, [TEAM_ROOT]],
    ['no roots', { default: 'code' }, { default: 'code' }, []],
    ['no value', undefined, {}, []],
  ])('prepends the shipped root to a !!js config that yields %s', (_case, whole, rest, roots) => {
    const row: PatchOptions = {
      insert: [{ id: 'agent-presets', name: 'x', config: { __jsExpr: 'whole // team config' } }],
    }
    const config: unknown = resolveAgentPresetsPatch([[row]], '/shipped')?.config

    expect(interpolate({ whole }, config))
      .toEqual({ ...rest, roots: [{ path: '/shipped', trust: 'system' }, ...roots] })
  })

  it('patches nothing without a roster row, or over literal roots that are not a list', () => {
    expect(resolveAgentPresetsPatch([[]], '/shipped')).toBeUndefined()
    const malformed: PatchOptions[] = [{ insert: [{ id: 'agent-presets', name: 'x', config: { roots: 'nope' } }] }]
    expect(resolveAgentPresetsPatch([malformed], '/shipped')).toBeUndefined()
  })
})
