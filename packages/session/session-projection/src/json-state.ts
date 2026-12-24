/**
 * Validators for persisted projection state that accept a value without
 * rebuilding it. Zod's `z.json()` and `z.record()` copy objects key by key,
 * and the copy drops an own data property named `__proto__`; a checkpoint
 * reread through them then differs from the state the log fold produces.
 * These schemas check the same JSON rules and return the input reference.
 * @module @arx-ai/arx-session-projection/src/json-state
 */

import { z } from 'zod'
import type { ZodType } from 'zod'

/** A JSON value: what `JSON.parse` can return. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

/** Whether a value is an object literal or `JSON.parse` result: an `Object.prototype` or null-prototype object. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Find the first part of a value that is not JSON: a string, finite number,
 * boolean, null, array of JSON values, or plain object whose own enumerable
 * string-keyed values are JSON values. A cyclic value exceeds the call stack
 * instead of failing.
 * @param value - the value to check.
 * @returns the path of that part, empty for `value` itself, or `undefined` when `value` is JSON.
 */
function nonJsonPath(value: unknown): (string | number)[] | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return undefined
  if (typeof value === 'number') return Number.isFinite(value) ? undefined : []
  if (!Array.isArray(value) && !isPlainRecord(value)) return []
  for (const [key, member] of Array.isArray(value) ? value.entries() : Object.entries(value)) {
    const path = nonJsonPath(member)
    if (path !== undefined) return [key, ...path]
  }
  return undefined
}

/**
 * A JSON value schema that returns the parsed input unchanged, own `__proto__`
 * keys included. Its issue carries the path of the first part that is not JSON.
 */
export const jsonValue: ZodType<JsonValue> = z.custom<JsonValue>().superRefine((value, ctx) => {
  const path = nonJsonPath(value)
  if (path !== undefined) ctx.addIssue({ code: 'custom', path, message: 'Expected a JSON value' })
})

/**
 * A string-keyed record schema that returns the parsed input unchanged, own
 * `__proto__` keys included. `value` only validates each entry and its output
 * is discarded: the matching input and output types reject a transform, and
 * the schema must not set a default either, which the types still accept. An
 * entry `value` refuses reports its own issues under the entry's key.
 * @param value - the schema every own enumerable value must satisfy.
 * @returns the record schema.
 */
export function plainRecord<T>(value: ZodType<T, T>): ZodType<Record<string, T>> {
  return z.custom<Record<string, T>>().superRefine((input, ctx) => {
    if (!isPlainRecord(input)) {
      ctx.addIssue({ code: 'custom', message: 'Expected a record' })
      return
    }
    for (const [key, entry] of Object.entries(input)) {
      for (const issue of value.safeParse(entry).error?.issues ?? []) {
        ctx.addIssue({ code: 'custom', path: [key, ...issue.path], message: issue.message })
      }
    }
  })
}
