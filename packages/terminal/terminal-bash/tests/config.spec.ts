import { describe, expect, it } from 'vitest'
import type { Config } from '@arx-ai/arx-terminal-bash/src/config.ts'
import { Config as ConfigSchema, resolveConfig, validateConfig } from '@arx-ai/arx-terminal-bash/src/config.ts'
import { MIN_MAX_READ_BYTES, MIN_SCROLLBACK_LINES, STARTUP_READ_LINES } from '@arx-ai/arx-terminal-bash/src/pwsh-setup.ts'

function config(overrides: Partial<Config> = {}): Config {
  return {
    backendType: 'shell', shellDialect: 'bash', shellPath: '/bin/bash', shellArgs: [], rows: 40, cols: 160,
    scrollbackLines: 100, scrollbackMaxBytes: 1024, maxReadBytes: 512,
    pollIntervalMs: 10, exactProbeAfterMs: 20, idleSilenceMs: 100, handoffGraceMs: 50, timeoutMs: 1000,
    disposeGraceMs: 100,
    ...overrides,
  }
}

describe('terminal-bash config', () => {
  it('accepts resolved positive bounds', () => {
    expect(() => { validateConfig(config()) }).not.toThrow()
  })

  it('rejects empty names, invalid numbers, and a read cap above retention', () => {
    expect(() => { validateConfig(config({ backendType: '' })) }).toThrow('backendType')
    expect(() => { validateConfig(config({ shellPath: '' })) }).toThrow('shellPath')
    expect(() => { validateConfig(config({ rows: 0 })) }).toThrow('rows')
    expect(() => { validateConfig(config({ rows: 1.5 })) }).toThrow('rows')
    expect(() => { validateConfig(config({ maxReadBytes: 2048 })) }).toThrow('must not exceed')
  })

  it('rejects a handoff grace shorter than one readiness poll', () => {
    expect(() => { validateConfig(config({ handoffGraceMs: 9, pollIntervalMs: 10 })) }).toThrow('handoffGraceMs must be at least pollIntervalMs')
    expect(() => { validateConfig(config({ handoffGraceMs: 10, pollIntervalMs: 10 })) }).not.toThrow()
  })
})

describe('terminal-bash maxReadBytes minimum', () => {
  it('rejects a read cap below the minimum at load and keeps the exact minimum and the default', () => {
    expect(() => ConfigSchema({ maxReadBytes: 64 })).toThrow(`$.maxReadBytes expected number >= ${MIN_MAX_READ_BYTES} but got 64`)
    expect(() => ConfigSchema({ maxReadBytes: MIN_MAX_READ_BYTES - 1 })).toThrow(`>= ${MIN_MAX_READ_BYTES}`)
    expect(ConfigSchema({ maxReadBytes: MIN_MAX_READ_BYTES }).maxReadBytes).toBe(MIN_MAX_READ_BYTES)
    expect(ConfigSchema({}).maxReadBytes).toBe(256 * 1024)
  })
})

describe('terminal-bash documented minimums', () => {
  it('matches the 98 bytes and 20 lines that the README and config docs state', () => {
    expect(MIN_MAX_READ_BYTES).toBe(98)
    expect(STARTUP_READ_LINES).toBe(20)
    expect(MIN_SCROLLBACK_LINES).toBe(STARTUP_READ_LINES)
  })
})

describe('terminal-bash scrollbackLines minimum', () => {
  it('rejects a retained line count below the minimum at load and keeps the exact minimum and the default', () => {
    expect(() => ConfigSchema({ scrollbackLines: MIN_SCROLLBACK_LINES - 1 }))
      .toThrow(`$.scrollbackLines expected number >= ${MIN_SCROLLBACK_LINES} but got ${MIN_SCROLLBACK_LINES - 1}`)
    expect(ConfigSchema({ scrollbackLines: MIN_SCROLLBACK_LINES }).scrollbackLines).toBe(MIN_SCROLLBACK_LINES)
    expect(ConfigSchema({}).scrollbackLines).toBe(10_000)
  })
})

describe('terminal-bash dialect resolution', () => {
  it('defaults bash argv to the interactive profile-free form', () => {
    const { shellPath, shellArgs, shellDialect } = resolveConfig({ backendType: 'shell', rows: 24, cols: 80 })
    expect(shellDialect).toBe('bash')
    expect(shellPath).toBe('/bin/bash')
    expect(shellArgs).toEqual(['--noprofile', '--norc', '-i'])
  })

  it('defaults pwsh argv to the interactive profile-free form and resolves the executable', () => {
    const resolved = resolveConfig({ backendType: 'shell', shellDialect: 'pwsh', rows: 24, cols: 80 })
    expect(resolved.shellDialect).toBe('pwsh')
    expect(resolved.shellPath.length).toBeGreaterThan(0)
    expect(resolved.shellArgs).toEqual(['-NoLogo', '-NoProfile'])
  })

  it('lets an explicit shell specification win over the dialect defaults', () => {
    const resolved = resolveConfig({
      backendType: 'shell', shellDialect: 'pwsh', shellPath: '/custom/pwsh', shellArgs: ['-NoProfile'], rows: 24, cols: 80,
    })
    expect(resolved.shellPath).toBe('/custom/pwsh')
    expect(resolved.shellArgs).toEqual(['-NoProfile'])
  })

  it('treats empty shell values as unset so Schemastery materialization cannot drop the dialect defaults', () => {
    // Schemastery materializes an absent optional array as `[]`; the resolver
    // must treat that shape like an unset value or a real bash spawn would
    // start non-interactive without the controlled prompt.
    const resolved = resolveConfig({
      backendType: 'shell', shellDialect: 'bash', shellPath: '', shellArgs: [], rows: 24, cols: 80,
    })
    expect(resolved.shellPath).toBe('/bin/bash')
    expect(resolved.shellArgs).toEqual(['--noprofile', '--norc', '-i'])
  })

  it('validates the effective shell path, not only the raw one', () => {
    expect(() => { validateConfig(resolveConfig({ backendType: 'shell', shellDialect: 'bash', rows: 24, cols: 80 })) }).not.toThrow()
    expect(() => { validateConfig(resolveConfig({ backendType: 'shell', shellDialect: 'pwsh', rows: 24, cols: 80 })) }).not.toThrow()
  })
})
