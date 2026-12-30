/** Published arx manifests and the loopback registry that serves packed tarballs. */

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { serveTarballs, type TarballRegistry } from './tarball-registry.ts'
import { requiredArxPeers } from './tarball.ts'

const manifest = {
  name: '@arx-ai/arx-consumer',
  version: '1.2.3',
  dependencies: { 'js-yaml': '^4.0.0' },
  peerDependencies: { '@arx-ai/cordis': '^4.0.2', '@arx-ai/arx-llm': '^1.2.3', '@arx-ai/arx-optional': '^1.2.3' },
  peerDependenciesMeta: { '@arx-ai/arx-optional': { optional: true } },
}

describe('the pack hook', () => {
  it('publishes required arx peers as dependencies and leaves every other manifest entry', async () => {
    const { hooks } = await import(new URL('pack-manifest.mjs', import.meta.url).href) as {
      hooks: { beforePacking(input: typeof manifest): typeof manifest }
    }
    expect(requiredArxPeers(manifest)).toEqual(['@arx-ai/arx-llm'])

    const packed = hooks.beforePacking(manifest)

    expect(packed.dependencies).toEqual({ 'js-yaml': '^4.0.0', '@arx-ai/arx-llm': '^1.2.3' })
    expect(packed.peerDependencies).toEqual({ '@arx-ai/cordis': '^4.0.2', '@arx-ai/arx-optional': '^1.2.3' })
    expect(requiredArxPeers(packed)).toEqual([])
    expect(hooks.beforePacking(packed)).toBe(packed)
  })
})

describe('serveTarballs', () => {
  let registry: TarballRegistry | undefined
  let directory: string | undefined
  afterEach(() => {
    registry?.close()
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true })
  })

  it('serves the packed manifest and its tarball, and answers 404 for any other package', async () => {
    directory = mkdtempSync(join(tmpdir(), 'arx-tarball-registry-'))
    mkdirSync(join(directory, 'package'))
    writeFileSync(join(directory, 'package', 'package.json'), JSON.stringify(manifest))
    // A relative archive name: GNU tar reads `C:` in a Windows path as a remote host.
    execFileSync('tar', ['-czf', 'consumer.tgz', 'package'], { cwd: directory })
    const tarball = join(directory, 'consumer.tgz')
    registry = await serveTarballs([tarball])

    const packument = await (await fetch(`${registry.url}@arx-ai%2farx-consumer`)).json() as {
      'dist-tags': unknown
      versions: Record<string, { peerDependencies: unknown; dist: { tarball: string } }>
    }
    const served = packument.versions['1.2.3']

    expect(registry.versions).toEqual(new Map([['@arx-ai/arx-consumer', '1.2.3']]))
    expect(packument['dist-tags']).toEqual({ latest: '1.2.3' })
    expect(served?.peerDependencies).toEqual(manifest.peerDependencies)
    const download = await fetch(served?.dist.tarball ?? '')
    expect(Buffer.from(await download.arrayBuffer()).equals(readFileSync(tarball))).toBe(true)
    expect((await fetch(`${registry.url}@arx-ai%2farx-absent`)).status).toBe(404)
  })
})
