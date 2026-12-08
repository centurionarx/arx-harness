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
 * Whether a value is JSON: a string, finite number, boolean, null, array of
 * JSON values, or plain object whose own enumerable string-keyed values are
 * JSON values. A cyclic value exceeds the call stack instead of failing.
 * @param value - the value to check.
 * @returns true when `value` is a JSON value.
 */
function isJsonValue(value: unknown): value is JsonValue {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return true
    case 'number':
      return Number.isFinite(value)
    case 'object':
      if (value === null) return true
      if (Array.isArray(value)) return value.every(isJsonValue)
      return isPlainRecord(value) && Object.values(value).every(isJsonValue)
    default:
      return false
  }
}

/** A JSON value schema that returns the parsed input unchanged, own `__proto__` keys included. */
export const jsonValue: ZodType<JsonValue> = z.custom<JsonValue>(isJsonValue, { message: 'Expected a JSON value' })

/**
 * A string-keyed record schema that returns the parsed input unchanged, own
 * `__proto__` keys included. `value` only validates each entry and its output
 * is discarded: the matching input and output types reject a transform, and
 * the schema must not set a default either, which the types still accept.
 * @param value - the schema every own enumerable value must satisfy.
 * @returns the record schema.
 */
export function plainRecord<T>(value: ZodType<T, T>): ZodType<Record<string, T>> {
  return z.custom<Record<string, T>>(
    input => isPlainRecord(input) && Object.values(input).every(entry => value.safeParse(entry).success),
    { message: 'Expected a record of valid values' },
  )
}
