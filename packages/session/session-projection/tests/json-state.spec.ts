/**
 * Persisted-state validators: `jsonValue` and `plainRecord` accept the JSON
 * values `z.json()` and `z.record()` accept, reject the same non-JSON inputs,
 * and return the input reference so an own `__proto__` key survives.
 */

import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { jsonValue, plainRecord } from '@arx-ai/arx-session-projection'

describe('jsonValue', () => {
  it('returns parsed JSON unchanged, own `__proto__` keys included', () => {
    const parsed: unknown = JSON.parse('{"__proto__":{"x":1},"list":[1,"a",true,null,{"__proto__":2}]}')
    const accepted = jsonValue.parse(parsed)
    expect(accepted).toBe(parsed)
    expect(Object.keys(accepted as object)).toEqual(['__proto__', 'list'])
    expect(Object.getPrototypeOf(accepted)).toBe(Object.prototype)
  })

  it('accepts every JSON scalar and a null-prototype object', () => {
    for (const value of ['', 0, -1.5, true, false, null, [], {}, Object.create(null) as object]) {
      expect(jsonValue.safeParse(value).success).toBe(true)
    }
  })

  it('rejects values JSON cannot hold', () => {
    class Point { x = 1 }
    const rejected: unknown[] = [
      undefined, Number.NaN, Number.POSITIVE_INFINITY, 1n, Symbol('s'), () => 1,
      new Point(), new Date(0), new Map(), [undefined], { nested: { value: Number.NaN } },
    ]
    for (const value of rejected) expect(jsonValue.safeParse(value).success).toBe(false)
  })

  it('reports the path of the first part that is not JSON', () => {
    expect(jsonValue.safeParse({ ok: 1, nested: { list: [0, undefined] } }).error?.issues)
      .toMatchObject([{ path: ['nested', 'list', 1], message: 'Expected a JSON value' }])
    expect(jsonValue.safeParse(1n).error?.issues).toMatchObject([{ path: [] }])
  })
})

describe('plainRecord', () => {
  const counts = plainRecord(z.number().nonnegative())

  it('returns the record unchanged, own `__proto__` keys included', () => {
    const parsed: unknown = JSON.parse('{"__proto__":1,"b":2}')
    const accepted = counts.parse(parsed)
    expect(accepted).toBe(parsed)
    expect(Object.keys(accepted)).toEqual(['__proto__', 'b'])
  })

  it('rejects a non-record or an entry the value schema refuses', () => {
    for (const value of [null, [], 'a', new Map(), { a: -1 }, { a: 'x' }]) {
      expect(counts.safeParse(value).success).toBe(false)
    }
  })

  it('reports each refused entry under its key', () => {
    const nested = plainRecord(z.object({ count: z.number() }))
    expect(nested.safeParse({ a: { count: 1 }, b: { count: 'x' }, c: null }).error?.issues.map(issue => issue.path))
      .toEqual([['b', 'count'], ['c']])
  })
})
