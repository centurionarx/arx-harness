# Agent Note: A projection checkpoint keeps own `__proto__` keys

Status: implemented

## Problem

The session projection cache stores each unit's state as JSON and validates it on reread. The row schema used `z.json()`, and the `session-stats` state schema used `z.record()` for `pendingCalls`. Both zod schemas build a new object key by key, and that copy drops an own data property named `__proto__`. A unit whose state is keyed by data it does not control therefore reopened with a different state than the log fold produces. In `session-stats`, `pendingCalls` is keyed by the provider-minted call id: a pending call with id `__proto__`, checkpointed mid-call and reopened, lost its start time, and the later `tool/result` added nothing to `toolMs`.

## Decision

`@arx-ai/arx-session-projection` exports two zod schemas for persisted state: `jsonValue`, which accepts a JSON value, and `plainRecord(value)`, which accepts a string-keyed record whose own values satisfy `value`. Both return the input reference instead of a copy, so every own key, `__proto__` included, survives. A plain object is one whose prototype is `Object.prototype` or null; numbers must be finite. A refused value reports the path of the part that failed. `plainRecord` uses its value schema only to validate, so that schema must not transform or default.

The cache row schema (`session-projection-cache/src/spec.ts`) validates `val` with `jsonValue`, and `session-stats` validates `pendingCalls` with `plainRecord`. Neither the domain version nor the unit's `stateVersion` changes: the accepted values are the same, and existing rows were already valid.

## Alternatives considered

**Reject `__proto__` keys at the durable boundary.** The key is valid JSON and valid fold state; refusing it would discard the checkpoint and force a full replay for every such session, and the log fold would still hold the key.

**Rebuild records with `Object.defineProperty`.** A custom transform could copy keys without the setter, but a copy gains nothing over returning the already-parsed value, and every unit would need the transform.

**Fix only the cache row schema.** Each unit's `stateSchema` parses the row again during restore, so a unit using `z.record()` still drops the key; `session-stats` needs the same validator.

## Consequences

A reopened state equals the state the log produces for keys spelled `__proto__`. The validators keep the input reference, so a caller that mutates a restored state mutates the parsed row; units already treat state as immutable. A cyclic value exceeds the call stack instead of failing validation, as with `z.json()`; values read from JSON cannot be cyclic. Units that later key state by external data should use these schemas instead of `z.record()` or `z.json()`.
