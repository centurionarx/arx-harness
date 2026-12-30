/** The consumer install's npm arguments and environment. */

import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { consumerEnvironment, consumerInstallArguments, duplicatedArxPackages, npmInvocation } from './verify-packed-install.ts'

describe('consumerInstallArguments', () => {
  it('excludes registry versions published within the hour before the install', () => {
    const now = new Date('2026-12-09T18:59:59.000Z')

    const args = consumerInstallArguments(now)

    expect(args).toContain('--before=2026-12-09T17:59:59.000Z')
  })

  it('installs without a lockfile and without optional dependencies', () => {
    expect(consumerInstallArguments(new Date(0)).slice(0, 5))
      .toEqual(['install', '--no-audit', '--no-fund', '--package-lock=false', '--omit=optional'])
  })
})

describe('consumerEnvironment', () => {
  it('keeps the npm cache inside the consumer directory whatever cache the host configures', () => {
    const environment = consumerEnvironment('/consumer', {
      PATH: '/bin', npm_config_cache: '/host/lower', NPM_CONFIG_CACHE: '/host/upper', NODE_OPTIONS: '--import x',
    })

    expect(Object.entries(environment).filter(([name]) => name.toLowerCase() === 'npm_config_cache'))
      .toEqual([['npm_config_cache', resolve('/consumer', '.npm-cache')]])
    expect(environment).toMatchObject({ PATH: '/bin', ARX_HOME: resolve('/consumer', '.arx') })
    expect(environment).not.toHaveProperty('NODE_OPTIONS')
  })
})

describe('npmInvocation', () => {
  it('runs the npm beside node.exe on Windows and npm from the PATH elsewhere', () => {
    expect(npmInvocation(['install'], 'win32', join('node', 'node.exe'))).toEqual({
      command: join('node', 'node.exe'),
      args: [join('node', 'node_modules', 'npm', 'bin', 'npm-cli.js'), 'install'],
    })
    expect(npmInvocation(['install'], 'linux')).toEqual({ command: 'npm', args: ['install'] })
  })
})

describe('duplicatedArxPackages', () => {
  it('names an arx package installed in two places and ignores other packages', () => {
    expect(duplicatedArxPackages([
      'node_modules/@arx-ai/arx-llm',
      'node_modules/@arx-ai/arx-session',
      'node_modules/@arx-ai/arx-session/node_modules/@arx-ai/arx-llm',
      'node_modules/semver',
      'node_modules/@arx-ai/arx-session/node_modules/semver',
    ])).toEqual(['@arx-ai/arx-llm'])
  })
})
