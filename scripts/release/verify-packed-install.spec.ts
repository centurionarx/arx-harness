/** The consumer install's npm arguments. */

import { describe, expect, it } from 'vitest'
import { consumerInstallArguments } from './verify-packed-install.ts'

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
