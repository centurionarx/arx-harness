import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { compareStagedToLockfile, lockedClosure, stagedPackages, verifyStagedLockfile } from './verify-staged-lockfile.ts'
import type { PnpmLockfile } from './verify-staged-lockfile.ts'

const roots: string[] = []

/** Write JSON values as formatted manifests and strings verbatim below `root`. */
function writeTree(root: string, files: Record<string, string | Record<string, unknown>>): string {
  for (const [relative, value] of Object.entries(files)) {
    mkdirSync(dirname(join(root, relative)), { recursive: true })
    writeFileSync(join(root, relative), typeof value === 'string' ? value : JSON.stringify(value))
  }
  return root
}

function fixture(files: Record<string, string | Record<string, unknown>>): string {
  const root = mkdtempSync(join(tmpdir(), 'arx-staged-lockfile-'))
  roots.push(root)
  return writeTree(root, files)
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const lockfile: PnpmLockfile = {
  importers: {
    'python/runtime': {
      dependencies: {
        '@scope/plugin': { version: 'link:../../packages/plugin' },
        'left': { version: '1.0.0(peer@2.0.0)' },
      },
      optionalDependencies: { 'native-linux': { version: '3.0.0' } },
    },
    'packages/plugin': {
      dependencies: {
        '@scope/runtime-peer': { version: 'link:../runtime-peer' },
        'right': { version: '4.0.0' },
      },
    },
    'packages/runtime-peer': {
      dependencies: { '@scope/plugin': { version: 'link:../plugin' } },
    },
    'packages/dev-only': {
      dependencies: { 'unrelated': { version: '9.9.9' } },
    },
  },
  packages: {
    'left@1.0.0': { resolution: { integrity: 'sha512-left' } },
    'peer@2.0.0': { resolution: { integrity: 'sha512-peer' } },
    'right@4.0.0': { resolution: { integrity: 'sha512-right' } },
    'native-linux@3.0.0': { resolution: { integrity: 'sha512-native' } },
    'native-dep@5.0.0': { resolution: { integrity: 'sha512-native-dep' } },
    'unrelated@9.9.9': { resolution: { integrity: 'sha512-unrelated' } },
  },
  snapshots: {
    'left@1.0.0(peer@2.0.0)': { dependencies: { peer: '2.0.0' } },
    'peer@2.0.0': {},
    'right@4.0.0': {},
    'native-linux@3.0.0': { dependencies: { 'native-dep': '5.0.0' } },
    'native-dep@5.0.0': {},
    'unrelated@9.9.9': {},
  },
}

describe('lockedClosure', () => {
  it('follows workspace links and peer-specialized snapshots, and marks optional-only packages', () => {
    const closure = lockedClosure(lockfile, 'python/runtime')
    expect([...closure.thirdParty.keys()].sort()).toEqual(['left@1.0.0', 'native-dep@5.0.0', 'native-linux@3.0.0', 'peer@2.0.0', 'right@4.0.0'])
    expect([...closure.required].sort()).toEqual(['left@1.0.0', 'peer@2.0.0', 'right@4.0.0'])
    expect([...closure.workspaceImporters].sort()).toEqual(['packages/plugin', 'packages/runtime-peer', 'python/runtime'])
    expect(closure.thirdParty.get('left@1.0.0')).toBe('sha512-left')
  })

  it('upgrades a package reached first through an optional edge when a required edge also reaches it', () => {
    const closure = lockedClosure({
      importers: { root: {
        optionalDependencies: { shared: { version: '1.0.0' } },
        dependencies: { shared: { version: '1.0.0' } },
      } },
      packages: { 'shared@1.0.0': {} },
      snapshots: { 'shared@1.0.0': {} },
    }, 'root')
    expect([...closure.required]).toEqual(['shared@1.0.0'])
    expect(closure.thirdParty.get('shared@1.0.0')).toBeUndefined()
  })

  it('resolves aliased dependencies by their real package and snapshot links from the lockfile root', () => {
    const closure = lockedClosure({
      importers: {
        'packages/app': { dependencies: {
          'cjs-alias': { version: 'real@1.0.0' },
          'scoped-alias': { version: '@scope/real@2.0.0(peer@3.0.0)' },
        } },
        'vendor/override': {},
      },
      packages: { 'real@1.0.0': {}, '@scope/real@2.0.0': {}, 'peer@3.0.0': {} },
      snapshots: {
        'real@1.0.0': { dependencies: { '@scope/override': 'link:vendor/override' } },
        '@scope/real@2.0.0(peer@3.0.0)': { dependencies: { peer: '3.0.0' } },
        'peer@3.0.0': {},
      },
    }, 'packages/app')
    expect([...closure.required].sort()).toEqual(['@scope/real@2.0.0', 'peer@3.0.0', 'real@1.0.0'])
    expect([...closure.workspaceImporters].sort()).toEqual(['packages/app', 'vendor/override'])
  })

  it('rejects a missing importer or package entry', () => {
    expect(() => lockedClosure(lockfile, 'python/missing')).toThrow('importer python/missing is absent')
    expect(() => lockedClosure({ importers: { root: { dependencies: { gone: { version: '1.0.0' } } } } }, 'root'))
      .toThrow('package gone@1.0.0 is absent')
  })
})

describe('compareStagedToLockfile', () => {
  const closure = lockedClosure(lockfile, 'python/runtime')
  const workspaceVersions = new Map([['@scope/plugin', '0.1.0'], ['@scope/runtime-peer', '0.1.0']])
  const stagedLockfile: PnpmLockfile = { packages: {
    'left@1.0.0': { resolution: { integrity: 'sha512-left' } },
    'peer@2.0.0': { resolution: { integrity: 'sha512-peer' } },
    'right@4.0.0': { resolution: { integrity: 'sha512-right' } },
  } }
  const matching = [
    { name: '@scope/plugin', version: '0.1.0', path: 'node_modules/@scope/plugin' },
    { name: 'left', version: '1.0.0', path: 'node_modules/left' },
    { name: 'peer', version: '2.0.0', path: 'node_modules/peer' },
    { name: 'right', version: '4.0.0', path: 'node_modules/right' },
  ]

  it('accepts a tree that installs the locked versions and omits optional-only packages', () => {
    expect(compareStagedToLockfile({ closure, workspaceVersions, staged: matching, stagedLockfile })).toEqual([])
  })

  it('reports a re-resolved version, a missing required package, and a stale workspace package', () => {
    const staged = [
      { name: '@scope/plugin', version: '0.0.9', path: 'node_modules/@scope/plugin' },
      { name: 'left', version: '1.0.0', path: 'node_modules/left' },
      { name: 'right', version: '4.1.0', path: 'node_modules/right' },
      { name: 'surprise', version: '1.0.0', path: 'node_modules/left/node_modules/surprise' },
    ]
    expect(compareStagedToLockfile({ closure, workspaceVersions, staged, stagedLockfile })).toEqual([
      'node_modules/@scope/plugin: workspace package @scope/plugin is 0.0.9, source manifest is 0.1.0',
      'node_modules/right: right@4.1.0 is not in the lockfile closure (locked: right@4.0.0)',
      'node_modules/left/node_modules/surprise: surprise@1.0.0 is not in the lockfile closure',
      'peer@2.0.0 is required by the lockfile closure but is not installed',
      'right@4.0.0 is required by the lockfile closure but is not installed',
    ])
  })

  it('reports an integrity that differs from the lockfile or that the deployed install did not record', () => {
    const tampered: PnpmLockfile = { packages: { ...stagedLockfile.packages, 'left@1.0.0': { resolution: { integrity: 'sha512-other' } } } }
    expect(compareStagedToLockfile({ closure, workspaceVersions, staged: matching, stagedLockfile: tampered })).toEqual([
      'node_modules/left: left@1.0.0 integrity sha512-other differs from the lockfile\'s sha512-left',
    ])
    expect(compareStagedToLockfile({ closure, workspaceVersions, staged: matching, stagedLockfile: undefined })).toHaveLength(3)
  })
})

describe('stagedPackages and verifyStagedLockfile', () => {
  it('reads hoisted, scoped, and nested packages and compares them with the workspace lockfile', async () => {
    const root = fixture({
      'pnpm-lock.yaml': [
        'lockfileVersion: \'9.0\'',
        'importers:',
        '  python/runtime:',
        '    dependencies:',
        '      \'@scope/plugin\': { specifier: \'workspace:^\', version: link:../../packages/plugin }',
        '  packages/plugin:',
        '    dependencies:',
        '      right: { specifier: ^4.0.0, version: 4.0.0 }',
        'packages:',
        '  right@4.0.0: { resolution: { integrity: sha512-right } }',
        'snapshots:',
        '  right@4.0.0: {}',
        '',
      ].join('\n'),
      'python/runtime/package.json': { name: 'runtime', version: '0.0.1' },
      'packages/plugin/package.json': { name: '@scope/plugin', version: '0.1.0' },
      'deploy/node_modules/.pnpm/lock.yaml': 'packages:\n  right@4.0.0: { resolution: { integrity: sha512-right } }\n',
      'deploy/node_modules/.bin/ignored/package.json': { name: 'ignored', version: '0.0.0' },
      'deploy/node_modules/@scope/plugin/package.json': { name: '@scope/plugin', version: '0.1.0' },
      'deploy/node_modules/@scope/plugin/node_modules/right/package.json': { name: 'right', version: '4.0.0' },
      'deploy/node_modules/not-a-package/README.md': 'no manifest',
    })
    const deployDir = join(root, 'deploy')
    expect((await stagedPackages(deployDir)).map(pkg => pkg.path).sort()).toEqual([
      join('node_modules', '@scope', 'plugin'),
      join('node_modules', '@scope', 'plugin', 'node_modules', 'right'),
    ])
    expect(await verifyStagedLockfile({ root, importerId: 'python/runtime', deployDir })).toEqual([])

    writeFileSync(join(deployDir, 'node_modules/@scope/plugin/node_modules/right/package.json'), JSON.stringify({ name: 'right', version: '4.2.0' }))
    expect(await verifyStagedLockfile({ root, importerId: 'python/runtime', deployDir })).toEqual([
      `${join('node_modules', '@scope', 'plugin', 'node_modules', 'right')}: right@4.2.0 is not in the lockfile closure (locked: right@4.0.0)`,
      'right@4.0.0 is required by the lockfile closure but is not installed',
    ])
  })

  it('rejects a workspace manifest without a version', async () => {
    const root = fixture({
      'pnpm-lock.yaml': 'lockfileVersion: \'9.0\'\nimporters:\n  python/runtime: {}\n',
      'python/runtime/package.json': { name: 'runtime' },
      'deploy/node_modules/.keep': '',
    })
    await expect(verifyStagedLockfile({ root, importerId: 'python/runtime', deployDir: join(root, 'deploy') }))
      .rejects.toThrow('workspace package runtime at python/runtime has no version')
  })

  it('rejects an installed manifest without a name or version', async () => {
    const root = fixture({ 'deploy/node_modules/broken/package.json': { name: 'broken' } })
    await expect(stagedPackages(join(root, 'deploy'))).rejects.toThrow('has no name or version')
  })
})
