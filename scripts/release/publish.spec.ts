/** Publish failure classification and the run's rate-limit deadline. */

import { describe, expect, it } from 'vitest'
import { classifyPublishFailure, RateLimitDeadline, rateLimitPolicy } from './publish.ts'

describe('classifyPublishFailure', () => {
  it('treats E429 as rate limiting, not a short transient failure', () => {
    const output = 'npm error code E429\nnpm error 429 Too Many Requests - PUT https://registry.npmjs.org/@arx-ai%2farx-code-runtime'
    expect(classifyPublishFailure(output)).toBe('rate-limited')
  })

  it('retries a write the registry did not commit', () => {
    expect(classifyPublishFailure('npm error code E409\nnpm error 409 Conflict - Failed to save packument')).toBe('transient')
  })

  it('surfaces a rejected payload', () => {
    expect(classifyPublishFailure('npm error code E403\nnpm error 403 You cannot publish over the previously published versions')).toBe('rejected')
  })
})

describe('rateLimitPolicy', () => {
  it('converts whole minutes to milliseconds', () => {
    expect(rateLimitPolicy('15', '240')).toEqual({ waitMs: 900_000, deadlineMs: 14_400_000 })
  })

  it.each([
    [undefined, '300'],
    ['0', '300'],
    ['1.5', '300'],
    ['15', '-1'],
  ])('refuses wait %s with deadline %s', (wait, total) => {
    expect(() => rateLimitPolicy(wait, total)).toThrow(/positive whole number of minutes/)
  })

  it('refuses a wait longer than the deadline', () => {
    expect(() => rateLimitPolicy('30', '15')).toThrow(/must not exceed/)
  })
})

describe('RateLimitDeadline', () => {
  it('grants a wait only while it ends by the deadline counted from the start', () => {
    const start = 1_000_000
    const deadline = new RateLimitDeadline(rateLimitPolicy('15', '40'), start)
    expect(deadline.nextWait(start)).toBe(900_000)
    expect(deadline.nextWait(start + 25 * 60_000)).toBe(900_000)
    expect(deadline.nextWait(start + 25 * 60_000 + 1)).toBeUndefined()
  })
})
