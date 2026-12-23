/**
 * Service Definition for the user-settings capability seam (`ctx.settings`). Providers store one raw document of
 * per-namespace sections; plugins register a namespace schema and read the
 * resolved value, which layers schema defaults, the registrant's composition
 * `base`, and the user document section, in that order.
 * @module @arx-ai/arx-settings
 */

import { Context, Service } from '@arx-ai/cordis'
import type z from '@arx-ai/schemastery'
import { redactSchema, redactSecrets } from './redact.ts'
import type { RedactedSecret } from './redact.ts'
import type { SettingsNamespace, SettingsUpdateSource } from './types.ts'

export { redactSecrets } from './redact.ts'
export type { RedactedSecret, RedactedValue } from './redact.ts'
export type { SettingsNamespace, SettingsUpdateSource } from './types.ts'

const NAMESPACE_PATTERN = /^[a-z][a-z0-9-]*$/

/**
 * Brand a raw string as a {@link SettingsNamespace}.
 * @param value - candidate namespace; lowercase kebab-case, as in plugin short names.
 * @returns the branded namespace.
 */
export function settingsNamespace(value: string): SettingsNamespace {
  if (!NAMESPACE_PATTERN.test(value)) {
    throw new TypeError(`settings namespace "${value}" must match ${String(NAMESPACE_PATTERN)}`)
  }
  return value as SettingsNamespace
}

/** When a namespace's changes take effect for its owner. */
export type SettingsApplies = 'live' | 'restart'

/**
 * Where a value handed to an owner's `validate` came from. `write` is an
 * in-process `update`, `replace`, or `mutate` whose caller receives the
 * refusal. `stored` is a section already in the provider's document, read at
 * registration or after an external change, where no caller can be refused.
 */
export type SettingsValueOrigin = 'write' | 'stored'

/** Registration options beyond the namespace schema. */
export interface SettingsRegisterOptions<T> {
  /** Composition-layer values resolved below the user layer (entry-config subset). */
  base?: Partial<T>
  /** Owner's effect timing, surfaced to configuration UIs; defaults to `live`. */
  applies?: SettingsApplies
  /**
   * Reject a resolved section the owner could not act on, for constraints its
   * schema cannot express — a cross-field requirement, or one field's validity
   * depending on another's. Throwing for a `write` refuses the write that
   * produced the value, so a caller learns at `update`/`replace`/`mutate`
   * instead of storing something that would silently disable the owner.
   *
   * Kept separate from the schema because the schema is also what a
   * configuration surface renders and what an absent section resolves through;
   * folding a cross-field check into it would change both.
   *
   * Throwing for a `stored` section keeps the namespace's last good value and
   * warns once the owner is registered, exactly as a schema failure does, so an
   * externally edited document cannot strand a running owner. The warning says
   * that the owner's validation refused the section and omits the thrown
   * message, which may quote a stored credential. At registration
   * there is no last good value yet, so {@link invalidStored} decides. An owner
   * that can serve the valid part of a stored section returns for `stored` and
   * reports the rest itself; the section then commits like any valid one.
   * @param value - the resolved section, schema-valid by construction.
   * @param origin - whether a write or a stored section produced the value.
   */
  validate?: (value: T, origin: SettingsValueOrigin) => void
  /**
   * What a stored section that fails the schema or `validate` does at
   * registration. `reject`, the default, fails the registration itself, which
   * suits an owner that must not run over configuration it refuses. `base`
   * registers the namespace over the composition `base` alone and logs an
   * error naming the namespace and the failing path of a schema failure, or
   * saying that the owner's validation refused the section;
   * later writes and document changes then resolve as for any registered
   * namespace, which is how the stored section gets corrected without a
   * restart. A `base` that fails by itself, judged as a `stored` value,
   * rejects the registration either way.
   */
  invalidStored?: 'reject' | 'base'
  /**
   * Dicts, as key paths from the section root through object fields, whose
   * entries the owner serves independently: one entry being unusable does not
   * change what the owner does with the others. A stored section that fails
   * the schema inside an entry of such a dict resolves without that entry
   * deciding the whole section. The failing entry takes the value it last
   * resolved to, which at registration is the value the composition `base`
   * alone gives it, or is left out when it has none; the removal covers the
   * entry's `base` fields too, so a partly applied entry never resolves. An
   * error names the entry and the failing path, never a value. A schema
   * failure outside every such entry, a `validate` failure, and every failure
   * of a write are judged for the whole section, as without this option. A
   * path that does not lead to a dict in the schema rejects the registration.
   *
   * A kept value is copied with `structuredClone` and resolved again with the
   * rest of the section, which places two requirements on the entry schema.
   * Its resolved value must resolve to itself: under a `transform` whose
   * output it would change again, the kept value changes on every failing
   * document. Its resolved value must also be data `structuredClone` can
   * copy; a value it cannot copy, such as a function, fails the resolution of
   * the whole section.
   */
  independentEntries?: readonly (readonly string[])[]
}

/** One registered namespace as surfaced to configuration UIs. */
export interface SettingsDescriptor {
  // TODO(settings-namespace-vocabulary): Rename `ns` to `namespace` across the
  // public API, provider contract, implementations, tests, and consumers.
  /** The registered namespace. */
  ns: SettingsNamespace
  /** Serialized Schemastery uid/refs envelope; defaults are sanitized under redaction. */
  schema: unknown
  /** Current resolved value. */
  value: unknown
  /**
   * Monotonic revision of the raw user section this descriptor was read at.
   * Send it back as `expectedRevision` on a write to refuse a stale one.
   */
  revision: number
  /** Registrant's composition `base` layer (detached), when one was declared. */
  base?: unknown
  /**
   * Raw user section from the stored document (detached), when one exists and
   * is well-formed; a field's presence here is what marks it user-overridden.
   */
  user?: unknown
  /** Owner's declared effect timing. */
  applies: SettingsApplies
  /** Schema-declared secret positions; present only under `redactSecrets`. */
  secrets?: RedactedSecret[]
  /**
   * Paths, from the section root, of the stored independent entries
   * ({@link SettingsRegisterOptions.independentEntries}) that the namespace is
   * not using as stored; present only when there is one. A write to the
   * namespace is refused while its section keeps such an entry, so a
   * configuration surface reads this list to offer their removal. A path holds
   * dict keys of the stored document and never a value.
   */
  setAside?: string[][]
}

/** Options for {@link SettingsProvider.describe}. */
export interface SettingsDescribeOptions {
  /**
   * Strip secret fields and undeclared keys from every data layer, sanitize
   * schema defaults, and enumerate secret slots. An unsupported schema, and a
   * resolved value or `base` incompatible with the schema, reject with
   * value-free errors; an incompatible stored `user` layer is described without
   * the independent entries the last stored resolution set aside, and omitted
   * from the descriptor when it is incompatible even then. A `credential-ref`
   * string outside the reference-name grammar, or inside it with the form of a
   * credential, is omitted from every layer.
   * Every wire consumer MUST enable this; verbatim descriptors are for trusted
   * same-process callers only.
   */
  redactSecrets?: boolean
}

/** Owner-facing handle for one registered namespace. */
export interface SettingsScope<T> {
  /** Current resolved value: schema defaults, then `base`, then the user layer. */
  get(): T
  /**
   * Observe committed changes to this namespace's resolved value. Invocations
   * of one callback run asynchronously, one at a time, in commit order; a
   * rejection is contained and logged like a sync throw. After the disposer
   * returns, no further invocation starts — one already queued is skipped;
   * one already started still settles, and service disposal waits for it.
   * @param callback - invoked after each commit with the next and previous values.
   * @returns the disposer removing this observer.
   */
  watch(callback: (next: T, prev: T) => void | Promise<void>): () => void
  /**
   * Merge a partial patch into this namespace's user layer and persist it.
   * @param patch - plain-object patch over the user section; JSON-compatible data
   * only (non-JSON values reject with their path before anything persists).
   */
  update(patch: object): Promise<void>
  /**
   * Replace this namespace's user section wholesale; absent keys re-inherit
   * the composition `base` and schema defaults (`replace({})` resets all).
   * @param section - the complete next user section; JSON-compatible data only,
   * as for {@link update}.
   */
  replace(section: object): Promise<void>
}

declare module '@arx-ai/cordis' {
  interface Context {
    settings: SettingsProvider
  }
}

/**
 * Deep equality over JSON-compatible data (objects, arrays, primitives) — the
 * Service Definition's single change-detection predicate, exported so the invariant
 * companion checks exactly the implementation's relation.
 * @param a - one JSON-compatible value.
 * @param b - the other JSON-compatible value.
 * @returns whether the two values are structurally equal.
 */
export function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((entry, index) => deepEqualJson(entry, b[index]))
  }
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const keys = Object.keys(left)
  if (keys.length !== Object.keys(right).length) return false
  return keys.every(key => key in right && deepEqualJson(left[key], right[key]))
}

/**
 * A write refused because the namespace moved since the caller read it. The
 * Service Definition's serialized write queue orders writes; it cannot tell a fresh writer
 * from one holding a stale snapshot, which is what this reports.
 */
export class SettingsConflictError extends Error {
  /** Stable machine code for wire layers mapping this to their own taxonomy. */
  readonly code = 'SETTINGS_CONFLICT'
  /** The revision the write expected. */
  readonly expected: number
  /** The revision the namespace actually stands at. */
  readonly actual: number

  /**
   * @param ns - the namespace whose write was refused.
   * @param expected - the revision the caller sent.
   * @param actual - the revision now stored.
   */
  constructor(ns: SettingsNamespace, expected: number, actual: number) {
    super(`settings namespace "${ns}" changed since it was read (expected revision ${String(expected)}, now ${String(actual)})`)
    this.name = 'SettingsConflictError'
    this.expected = expected
    this.actual = actual
  }
}

/** Whether a value is a plain data object (not an array, null, or class instance). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * One path-addressed edit to a namespace's user section. Path mutation exists
 * for a caller holding an INCOMPLETE view of the section — a configuration UI
 * reads the redacted descriptor, which by construction never received the
 * `role('secret')` fields. Such a caller can name the field it means without
 * restating the section: a wholesale `replace` rebuilt from a redacted
 * document silently deletes every secret the wire never returned.
 */
export type SettingsPathOp =
  | { op: 'set'; path: readonly string[]; value: unknown }
  | { op: 'unset'; path: readonly string[] }

/** Apply one path op to a detached section, returning the next section. */
function applyPathOp(section: Record<string, unknown>, op: SettingsPathOp): Record<string, unknown> {
  const [head, ...rest] = op.path
  // The empty path addresses the section itself.
  if (head === undefined) {
    if (op.op === 'unset') return {}
    if (!isPlainObject(op.value)) {
      throw new TypeError('settings mutate: setting the section root requires a plain object')
    }
    return { ...op.value }
  }
  if (rest.length === 0) {
    if (op.op === 'set') return { ...section, [head]: op.value }
    const { [head]: _removed, ...kept } = section
    return kept
  }
  const child = section[head]
  if (!isPlainObject(child)) {
    // Unsetting through an absent path is already satisfied; setting through
    // one creates the intermediate objects it needs.
    if (op.op === 'unset') return section
    return { ...section, [head]: applyPathOp({}, { ...op, path: rest }) }
  }
  return { ...section, [head]: applyPathOp(child, { ...op, path: rest }) }
}

/** Human label for a value that lossless JSON cannot represent (numbers reject inline). */
function describeRejected(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (typeof value === 'object' && value !== null) {
    const proto = Object.getPrototypeOf(value) as { constructor?: { name?: string } } | null
    const name = proto?.constructor?.name
    return name === undefined || name === 'Object' ? 'a non-plain object' : `a ${name}`
  }
  return `a ${typeof value}`
}

/**
 * Detach and validate one write input in a single walk before persistence:
 * only JSON data (plain objects, arrays, strings, finite numbers,
 * booleans, `null`) may reach a provider document. `structuredClone` alone
 * would admit Dates, Maps, BigInts, and cycles that YAML/JSON storage then
 * silently distorts on the reload round-trip. `undefined` entries in objects
 * are skipped — the same sparse-patch semantics as {@link mergeLayers} — while
 * an `undefined` array entry is rejected rather than coerced.
 * @param root - plain-object write input (caller-checked).
 * @param reject - builds the validation error from a value label and its `$`-rooted path.
 * @returns the detached JSON-compatible clone.
 */
function cloneJsonShaped(
  root: Record<string, unknown>,
  reject: (label: string, path: string) => TypeError,
): Record<string, unknown> {
  const visiting = new WeakSet<object>()
  const clone = (value: unknown, path: string): unknown => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw reject('a non-finite number', path)
      return value
    }
    if (Array.isArray(value)) {
      if (visiting.has(value)) throw reject('a circular reference', path)
      visiting.add(value)
      const entries = value.map((entry, index) => clone(entry, `${path}[${index}]`))
      // Un-mark on exit so one object referenced twice without a cycle passes.
      visiting.delete(value)
      return entries
    }
    if (isPlainObject(value)) {
      if (visiting.has(value)) throw reject('a circular reference', path)
      visiting.add(value)
      // TODO(settings-json-properties): Use property-safe construction here and
      // in mergeLayers so valid JSON keys such as "__proto__" remain own data.
      const out: Record<string, unknown> = {}
      for (const [key, entry] of Object.entries(value)) {
        if (entry === undefined) continue
        out[key] = clone(entry, `${path}.${key}`)
      }
      visiting.delete(value)
      return out
    }
    throw reject(describeRejected(value), path)
  }
  return clone(root, '$') as Record<string, unknown>
}

/**
 * Layer `over` onto `under`: plain objects merge recursively, every other
 * value (arrays included) replaces the lower layer wholesale. `over` never
 * carries `undefined` entries — sections come from parsed documents and write
 * snapshots pass {@link cloneJsonShaped}, which strips them so a sparse patch
 * cannot erase lower keys.
 */
function mergeLayers(under: unknown, over: unknown): unknown {
  if (over === undefined) return under
  if (!isPlainObject(under) || !isPlainObject(over)) return over
  const merged: Record<string, unknown> = { ...under }
  for (const [key, value] of Object.entries(over)) {
    merged[key] = key in merged ? mergeLayers(merged[key], value) : value
  }
  return merged
}

/**
 * The `$`-rooted location of a schema failure, without the rejected value.
 * The error is recognized by name because this module imports schemastery for
 * its types only.
 * @param error - the failure a namespace resolution threw.
 * @returns the path in the `$.key[index]` form schemastery messages use, or
 *   `undefined` for a failure that is not a schema validation error.
 */
function schemaFailurePath(error: unknown): string | undefined {
  return schemaFailureKeys(error)?.reduce<string>(
    (prefix, segment) => typeof segment === 'string' ? `${prefix}.${segment}` : `${prefix}[${String(segment)}]`,
    '$',
  )
}

/**
 * An owner `validate` failure of a stored section. A report recognizes it to
 * say which check refused the section without the owner's message, which may
 * quote a stored credential. `cause` holds what the owner threw.
 */
class StoredSectionRefusal extends Error {
  constructor(cause: unknown) {
    super('settings: the owner\'s validation refused the stored section', { cause })
  }
}

/**
 * Where a stored section failed, as the tail of a log line: the path of a
 * schema failure or the owner's check, never a failure message.
 * @param error - the failure a stored resolution threw.
 * @returns the text to append, empty for any other failure.
 */
function storedFailureSite(error: unknown): string {
  if (error instanceof StoredSectionRefusal) return ' (refused by its owner\'s validation)'
  const path = schemaFailurePath(error)
  return path === undefined ? '' : ` at ${path}`
}

/**
 * The keys leading to a schema failure, from the section root.
 * @param error - the failure a namespace resolution threw.
 * @returns the object keys and array indexes in order, or `undefined` for a
 *   failure that is not a schema validation error.
 */
function schemaFailureKeys(error: unknown): readonly PropertyKey[] | undefined {
  if (!(error instanceof TypeError) || error.name !== 'ValidationError') return undefined
  return (error as TypeError & { options?: { path?: readonly PropertyKey[] } }).options?.path ?? []
}

/**
 * The independent dict entry a stored schema failure falls inside.
 * @param error - the failure the schema threw for the candidate.
 * @param dicts - the registration's independent dict paths.
 * @param candidate - the merged candidate the schema refused.
 * @returns the entry's path from the section root, or `undefined` when the
 *   failure is not a schema validation error or lies outside every entry.
 */
function failingEntry(
  error: unknown,
  dicts: readonly (readonly string[])[],
  candidate: unknown,
): string[] | undefined {
  const path = schemaFailureKeys(error)
  if (path === undefined) return undefined
  for (const dict of dicts) {
    const key = path[dict.length]
    if (typeof key !== 'string' || !dict.every((segment, index) => path[index] === segment)) continue
    const entries = valueAtPath(candidate, dict)
    if (isPlainObject(entries) && Object.hasOwn(entries, key)) return [...dict, key]
  }
  return undefined
}

/** Read the value a key path leads to through plain objects, or `undefined` when it leads nowhere. */
function valueAtPath(root: unknown, path: readonly string[]): unknown {
  let value = root
  for (const segment of path) {
    if (!isPlainObject(value) || !Object.hasOwn(value, segment)) return undefined
    value = value[segment]
  }
  return value
}

/**
 * Reject an independent-entries path that the schema cannot honor. The check
 * reads the schema's node relations, so it runs no schema callback.
 * @param ns - the namespace being registered, for the diagnostic.
 * @param schema - the namespace schema.
 * @param dicts - the declared independent dict paths.
 */
function assertIndependentDicts(
  ns: SettingsNamespace,
  schema: z<unknown>,
  dicts: readonly (readonly string[])[],
): void {
  /** The schemastery node relations this walk reads; an `object` node always carries `dict`. */
  interface Node { type: string; dict: Record<string, Node | undefined> }
  for (const path of dicts) {
    let node: Node | undefined = schema as unknown as Node
    for (const segment of path) node = node?.type === 'object' ? node.dict[segment] : undefined
    if (node?.type !== 'dict') {
      throw new TypeError(`settings namespace "${ns}" declares independent entries at ${
        JSON.stringify(path)}, which is not a dict reached through object fields of its schema`)
    }
  }
}

/** Recursively freeze one resolved value so handed-out snapshots stay immutable. */
function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value
  for (const entry of Object.values(value)) deepFreeze(entry)
  return Object.freeze(value)
}

/** One registered watcher and its serialized invocation chain. */
interface SettingsWatcher {
  callback: (next: never, prev: never) => void | Promise<void>
  /** Settled tail: invocations of this callback run one at a time, in commit order. */
  tail: Promise<void>
  /** Cleared by the disposer: a queued invocation checks this before starting. */
  active: boolean
}

/** One live namespace registration owned by a registrant fiber. */
interface SettingsRegistration {
  ns: SettingsNamespace
  schema: z<unknown>
  base: unknown
  applies: SettingsApplies
  /** Owner-supplied check for constraints the schema cannot express. */
  validate?: (value: unknown, origin: SettingsValueOrigin) => void
  /** Dict paths whose stored entries fail the schema one at a time. */
  independentEntries: readonly (readonly string[])[]
  /**
   * Paths of the independent entries the current document's stored resolution
   * set aside; empty after a write, whose section resolved whole.
   */
  setAside: readonly (readonly string[])[]
  resolved: unknown
  /**
   * Monotonic counter over this namespace's RAW user section — bumped by any
   * change to what is stored, including one whose resolved value is
   * unchanged (adding an override equal to the composition base). Editors
   * carry it as `expectedRevision` to detect a concurrent write, and the
   * document event carries it so another tab learns a field went from
   * inherited to overridden.
   */
  revision: number
  watchers: Set<SettingsWatcher>
}

/** A stored section's resolved value and the independent entries that did not resolve as stored. */
interface StoredResolution<T> {
  value: T
  setAside: string[][]
}

/**
 * Abstract settings service. Providers implement raw-document storage
 * (`load`/`persist`) and push external changes through {@link Settings.publish};
 * the base class owns namespace registration, resolution, validation, change
 * detection, and the `settings/updated` commit event.
 */
export abstract class SettingsProvider extends Service {
  private readonly registrations = new Map<SettingsNamespace, SettingsRegistration>()
  /** Latest published raw document; empty until the provider's first publish. */
  private document: Record<string, unknown> = {}
  /** Per-namespace write chains; settled tails, so a failure never poisons the queue. */
  private readonly writeQueues = new Map<SettingsNamespace, Promise<unknown>>()
  /** In-flight watcher invocation segments, drained by the dispose teardown. */
  private readonly pendingTails = new Set<Promise<void>>()
  /** Set at service dispose: refuse new writes while queued ones drain. */
  private stopped = false

  /** Opaque read of {@link stopped}: control flow cannot narrow it across awaits. */
  private isStopped(): boolean {
    return this.stopped
  }

  constructor(ctx: Context) {
    super(ctx, 'settings')
  }

  /**
   * Load the provider's document once and publish it before the service
   * becomes injectable, and register the write-drain teardown. Providers with
   * their own init (watchers, connections) delegate here first via
   * `yield* super[Service.init]()`; their disposers then run before the drain.
   */
  async* [Service.init](): AsyncGenerator<() => Promise<void> | void, void, void> {
    yield async () => {
      // Teardown: refuse new writes and new watcher starts, then wait until
      // every queued write chain and every started watcher invocation settles
      // so disposal completes only once storage and observers are quiescent.
      // Invocations queued but not yet started skip via the stopped check.
      this.stopped = true
      await Promise.allSettled([...this.writeQueues.values(), ...this.pendingTails])
    }
    this.publish(await this.load())
  }

  /** Whether {@link update} may persist through this provider. */
  abstract readonly writable: boolean

  /**
   * Absolute path of the provider's user-editable document, when its storage
   * is one local file. Configuration surfaces use this only as availability
   * metadata; the guarded open operation resolves the path again Host-side.
   * Non-file providers leave it undefined and expose no open-document affordance.
   * @returns the absolute local document path, or undefined for non-file storage.
   */
  get documentPath(): string | undefined {
    return undefined
  }

  /**
   * Prepare the provider's user-editable document for a native editor. File
   * providers may materialize an absent document before returning its path;
   * non-file providers return undefined.
   * @returns the absolute local document path, or undefined for non-file storage.
   */
  prepareDocument(): Promise<string | undefined> {
    return Promise.resolve(this.documentPath)
  }

  /**
   * Read the provider's current raw document (namespace to raw section).
   * @returns the detached raw document.
   */
  protected abstract load(): Promise<Record<string, unknown>>

  /**
   * Durably store one namespace's merged user section.
   * @param ns - the namespace being written.
   * @param section - the complete merged user section to store.
   */
  protected abstract persist(ns: SettingsNamespace, section: Record<string, unknown>): Promise<void>

  /**
   * Register a namespace schema and receive its owner scope. The registration
   * is an effect on the calling plugin's fiber: disposing that fiber removes
   * the namespace and its observers. An invalid stored section fails the
   * registration itself — the earliest point where the schema can judge it —
   * unless `options.invalidStored` is `base`.
   * @param ns - unique namespace; duplicate registration fails loud.
   * @param schema - schemastery schema resolving this namespace's value.
   * @param options - composition `base` layer, effect timing, owner check,
   *   the disposition of an invalid stored section, and the dicts whose
   *   stored entries fail one at a time.
   * @returns the owner scope for reads, observation, and updates.
   */
  register<T>(ns: SettingsNamespace, schema: z<T>, options?: SettingsRegisterOptions<T>): SettingsScope<T> {
    if (this.registrations.has(ns)) {
      throw new Error(`settings namespace "${ns}" is already registered`)
    }
    const independentEntries = options?.independentEntries ?? []
    assertIndependentDicts(ns, schema as z<unknown>, independentEntries)
    const first = this.resolveAtRegistration(ns, schema, options)
    const registration: SettingsRegistration = {
      ns,
      schema: schema as z<unknown>,
      base: options?.base,
      applies: options?.applies ?? 'live',
      ...options?.validate === undefined
        ? {}
        : { validate: options.validate as (value: unknown, origin: SettingsValueOrigin) => void },
      independentEntries,
      setAside: first.setAside,
      resolved: deepFreeze(first.value),
      revision: 0,
      watchers: new Set(),
    }
    this.ctx.effect(() => {
      this.registrations.set(ns, registration)
      // TODO(settings-registration-quiescence): Deactivate every watcher and await
      // its tail on disposal so callbacks cannot outlive the registrant fiber.
      return () => this.registrations.delete(ns)
    }, `settings.register(${JSON.stringify(String(ns))})`)
    return {
      get: () => registration.resolved as T,
      watch: (callback) => {
        const watcher: SettingsWatcher = { callback: callback, tail: Promise.resolve(), active: true }
        registration.watchers.add(watcher)
        return () => {
          watcher.active = false
          registration.watchers.delete(watcher)
        }
      },
      update: patch => this.update(ns, patch),
      replace: section => this.replace(ns, section),
    }
  }

  /**
   * Describe every registered namespace for configuration surfaces, including
   * the composition `base` and raw user layers so a form can mark which fields
   * the user overrode (presence in `user`) and what a reset returns to.
   * Redacted reads reject unsupported schemas, recursive graphs, and a resolved
   * value or `base` incompatible with the schema, without quoting schema text
   * or values. A stored `user` layer incompatible with the schema is described
   * without the independent entries its resolution set aside, and omitted when
   * it is incompatible even then, so an absent `user` means either no stored
   * section or one that redaction cannot project. Redacted reads never run
   * schema callbacks.
   * @param options - redaction switch; wire surfaces must redact.
   * @returns one descriptor per registered namespace, in registration order.
   */
  describe(options?: SettingsDescribeOptions): SettingsDescriptor[] {
    return [...this.registrations.values()].map((registration) => {
      let user: Record<string, unknown> | undefined
      try {
        user = this.section(registration.ns)
      } catch {
        // A malformed stored section already warned at publish and kept the
        // last good resolved value; only that malformed shape can throw here,
        // and describing it as "no user layer" keeps this read total.
        user = undefined
      }
      const schema = registration.schema as z<never>
      const redacted = options?.redactSecrets === true ? redactSecrets(schema, registration.resolved) : undefined
      const detach = (value: unknown): unknown => {
        if (value === undefined) return undefined
        return redacted === undefined ? structuredClone(value) : redactSecrets(schema, value).value
      }
      const base = detach(registration.base)
      let detachedUser: unknown
      // The stored layer as it is, then without the independent entries its
      // resolution set aside: those are the entries the namespace is not using
      // as stored, and the usual reason the whole layer cannot be projected.
      const layers = user === undefined || registration.setAside.length === 0
        ? [user]
        : [user, registration.setAside.reduce((layer, path) => applyPathOp(layer, { op: 'unset', path }), user)]
      for (const layer of layers) {
        try {
          detachedUser = detach(layer)
          break
        } catch {
          // The schema graph and the base layer redacted above, so only a
          // stored section incompatible with the schema can throw here. It
          // was already reported when it failed to resolve, and a layer no
          // attempt can redact is described as "no user layer".
        }
      }
      return {
        ns: registration.ns,
        schema: redacted === undefined ? registration.schema.toJSON() : redactSchema(schema),
        value: redacted === undefined ? registration.resolved : redacted.value,
        revision: registration.revision,
        ...base === undefined ? {} : { base },
        ...detachedUser === undefined ? {} : { user: detachedUser },
        applies: registration.applies,
        ...redacted === undefined ? {} : { secrets: redacted.secrets },
        ...registration.setAside.length === 0 ? {} : { setAside: registration.setAside.map(path => [...path]) },
      }
    })
  }

  /**
   * Read one registered namespace's resolved value.
   * @param ns - the namespace to read.
   * @returns the resolved value, or `undefined` while unregistered.
   */
  get(ns: SettingsNamespace): unknown {
    return this.registrations.get(ns)?.resolved
  }

  /**
   * Merge a patch into one registered namespace's user layer, validate the
   * resolved candidate, persist through the provider, then commit and emit.
   * A validation failure rejects before anything is persisted. Writes to one
   * namespace are serialized: concurrent updates apply in call order, each
   * merging over the previous write's committed section.
   * @param ns - the registered namespace to update.
   * @param patch - plain-object patch over the user section.
   * @param expectedRevision - the descriptor `revision` the caller read; a
   *   namespace that moved past it rejects with {@link SettingsConflictError}.
   */
  async update(ns: SettingsNamespace, patch: object, expectedRevision?: number): Promise<void> {
    return this.write(ns, patch, 'merge', expectedRevision)
  }

  /**
   * Replace one registered namespace's user section wholesale, validate,
   * persist, then commit and emit. Keys absent from `section` fall back to the
   * composition `base` and schema defaults — this is the removal/reset path a
   * merge-only patch cannot express (`replace({})` re-inherits everything).
   * @param ns - the registered namespace to replace.
   * @param section - the complete next user section.
   * @param expectedRevision - the descriptor `revision` the caller read; a
   *   namespace that moved past it rejects with {@link SettingsConflictError}.
   */
  async replace(ns: SettingsNamespace, section: object, expectedRevision?: number): Promise<void> {
    return this.write(ns, section, 'replace', expectedRevision)
  }

  /**
   * Apply path-addressed edits to one registered namespace's user section,
   * validate, persist, then commit and emit. The ops are applied to the
   * section as it stands when the write reaches the front of the queue, so a
   * caller never has to restate fields it did not touch — and, crucially,
   * cannot delete fields it never saw. This is the write path for any caller
   * holding a redacted view; `replace` remains the wholesale reset.
   * @param ns - the registered namespace to edit.
   * @param ops - ordered path edits; later ops observe earlier ones.
   * @param expectedRevision - the descriptor `revision` the caller read; a
   *   namespace that moved past it rejects with {@link SettingsConflictError}.
   */
  async mutate(ns: SettingsNamespace, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<void> {
    if (!Array.isArray(ops)) throw new TypeError(`settings mutate for "${ns}" must be an array of path ops`)
    for (const op of ops) {
      if (!isPlainObject(op) || (op['op'] !== 'set' && op['op'] !== 'unset')) {
        throw new TypeError(`settings mutate for "${ns}" ops must be {op:'set'|'unset', path}`)
      }
      if (!Array.isArray(op['path']) || (op['path'] as unknown[]).some(part => typeof part !== 'string')) {
        throw new TypeError(`settings mutate for "${ns}" op paths must be arrays of strings`)
      }
    }
    return this.write(ns, ops, 'mutate', expectedRevision)
  }

  /** Validate a write, then queue it on the namespace's serialized write chain. */
  private write(
    ns: SettingsNamespace,
    input: object,
    mode: 'merge' | 'replace' | 'mutate',
    expectedRevision?: number,
  ): Promise<void> {
    const verb = mode === 'merge' ? 'update' : mode === 'replace' ? 'replace' : 'mutate'
    const registration = this.registrations.get(ns)
    if (registration === undefined) {
      throw new Error(`settings namespace "${ns}" is not registered`)
    }
    if (this.isStopped()) {
      throw new Error(`settings service is disposed: "${ns}" cannot be written`)
    }
    if (!this.writable) {
      throw new Error(`settings provider is read-only: "${ns}" cannot be updated in-process`)
    }
    // A mutate's ops array is wrapped so one JSON-shape walk covers both
    // shapes; merge/replace carry the section itself.
    let payload: Record<string, unknown>
    if (mode === 'mutate') {
      payload = { ops: input }
    } else {
      if (!isPlainObject(input)) throw new TypeError(`settings ${verb} for "${ns}" must be a plain object`)
      payload = input
    }
    // Snapshot at call time: the queue must never read a caller-owned object
    // the caller may keep mutating while the write waits its turn. The same
    // walk rejects values that JSON cannot preserve (see cloneJsonShaped).
    const snapshot = cloneJsonShaped(payload, (label, path) =>
      new TypeError(`settings ${verb} for "${ns}" must contain only JSON-compatible data (found ${label} at ${path})`))
    const previous = this.writeQueues.get(ns) ?? Promise.resolve()
    // Chain past a failed predecessor: one rejected write must not poison the
    // namespace queue for every later caller.
    const run = previous.catch(() => undefined).then(async () => {
      if (this.isStopped()) {
        throw new Error(`settings service was disposed before it ran the queued ${verb} of "${ns}"`)
      }
      if (this.registrations.get(ns) !== registration) {
        throw new Error(`settings namespace "${ns}" registration was disposed before the queued ${verb} ran`)
      }
      // Every mode derives from the section as it stands NOW, at the front of
      // the queue — never from whatever the caller last saw. A stored section
      // that is not an object holds no keys to merge into or edit, so the
      // write starts from an empty section and replaces it.
      const stored = this.document[ns]
      const current = isPlainObject(stored) ? stored : {}
      // The revision check belongs HERE, not at call time: the queue orders
      // writes but cannot tell a fresh writer from one holding a snapshot
      // that a predecessor already superseded.
      if (expectedRevision !== undefined && expectedRevision !== registration.revision) {
        throw new SettingsConflictError(ns, expectedRevision, registration.revision)
      }
      const section = mode === 'merge'
        ? mergeLayers(current, snapshot) as Record<string, unknown>
        : mode === 'replace'
          ? snapshot
          : (snapshot['ops'] as SettingsPathOp[]).reduce(applyPathOp, current)
      const next = deepFreeze(this.resolve(registration.schema, registration.base, section, 'write', registration.validate))
      await this.persist(ns, section)
      // The write reached storage either way; the cache must say so. Commit
      // only when this registration is still the namespace owner — a fiber
      // disposed (or replaced) mid-persist must not receive the notification.
      this.document[ns] = section
      // The section resolved whole as a write, so no entry of it is set aside.
      registration.setAside = []
      // TODO(settings-replacement-resync): Re-resolve any replacement registration
      // from this persisted section so an old in-flight write cannot leave it stale.
      if (this.registrations.get(ns) === registration && !this.isStopped()) {
        // An absent section and the empty section it is written from compare
        // equal; a stored section that is not an object compares as stored, so
        // replacing it always counts as a document change.
        this.bumpRevision(registration, stored === undefined ? current : stored, section)
        this.commit(registration, next, 'update')
      }
    })
    this.writeQueues.set(ns, run)
    return run
  }

  /**
   * Provider hook: commit a complete raw document observed in storage. Each
   * registered namespace re-resolves; an invalid section keeps that
   * namespace's last good value and warns, other namespaces still commit. A
   * schema failure inside an independent entry stays with that entry instead
   * ({@link SettingsRegisterOptions.independentEntries}).
   * @param doc - the detached raw document (unregistered sections preserved).
   * @param source - change origin; defaults to `provider`.
   */
  protected publish(doc: Record<string, unknown>, source: SettingsUpdateSource = 'provider'): void {
    // Read every raw section BEFORE swapping the document, so the revision
    // bump below compares what was stored with what now is — an external edit
    // moves the revision exactly like an in-process write.
    const before = new Map<SettingsNamespace, unknown>()
    for (const registration of this.registrations.values()) {
      try {
        before.set(registration.ns, this.section(registration.ns))
      } catch {
        // A malformed stored section is not a readable "before"; treating it
        // as absent still bumps against any well-formed replacement.
        before.set(registration.ns, undefined)
      }
    }
    this.document = doc
    for (const registration of this.registrations.values()) {
      let next: unknown
      try {
        const resolution = this.resolveStored(registration.ns, registration.schema, {
          base: registration.base,
          validate: registration.validate,
          independentEntries: registration.independentEntries,
          previous: () => registration.resolved,
          kept: 'keeps its last good value',
        })
        registration.setAside = resolution.setAside
        next = deepFreeze(resolution.value)
      } catch (error) {
        // Only where it failed: schema and owner validation errors may quote credentials.
        this.ctx.logger.warn(
          'settings: keeping last good "%s" after invalid stored section%s',
          registration.ns,
          storedFailureSite(error),
        )
        registration.setAside = []
        continue
      }
      this.bumpRevision(registration, before.get(registration.ns), this.section(registration.ns))
      this.commit(registration, next, source)
    }
  }

  /** Read one namespace's raw user section, rejecting non-object sections. */
  private section(ns: SettingsNamespace): Record<string, unknown> | undefined {
    const section = this.document[ns]
    if (section === undefined) return undefined
    if (!isPlainObject(section)) {
      throw new TypeError(`settings section "${ns}" must be an object of keys`)
    }
    return section
  }

  /** Resolve one namespace value: schema defaults, then `base`, then the user layer. */
  private resolve<T>(
    schema: z<T>,
    base: unknown,
    section: Record<string, unknown> | undefined,
    origin: SettingsValueOrigin,
    validate?: (value: T, origin: SettingsValueOrigin) => void,
  ): T {
    // The merged candidate is untyped by construction; the schema call is the
    // runtime validation that admits it into T.
    const value = schema(mergeLayers(base, section) as never)
    // The owner's own check runs on the admitted value, so it sees defaults
    // and the composition base exactly as the owner will.
    validate?.(value, origin)
    return value
  }

  /**
   * Resolve a stored section, letting a schema failure inside an independent
   * dict entry stay with that entry: the entry is replaced by the value it
   * resolved to before, then removed if that fails too or it had none, and the
   * section is resolved again. Each entry is replaced at most once and removed
   * at most once, which bounds the retries.
   * @param ns - the namespace being resolved, for diagnostics.
   * @param schema - the namespace schema.
   * @param options - the layers and checks of the registration, the thunk for
   *   the value its entries resolved to before, and the diagnostic wording for
   *   an entry that keeps that value.
   * @returns the resolved value and the paths of the entries set aside.
   * @throws the schema failure of a section that fails outside every
   *   independent entry, or a {@link StoredSectionRefusal} holding the owner's
   *   `validate` failure.
   */
  private resolveStored<T>(
    ns: SettingsNamespace,
    schema: z<T>,
    options: {
      base: unknown
      validate: ((value: T, origin: SettingsValueOrigin) => void) | undefined
      independentEntries: readonly (readonly string[])[]
      previous: () => unknown
      kept: string
    },
  ): StoredResolution<T> {
    let candidate = mergeLayers(options.base, this.section(ns))
    /** Entry path (JSON) to its first failing path and whether it holds a previous value. */
    const setAside = new Map<string, { entry: string[]; failed: string; kept: boolean }>()
    let value: T
    for (;;) {
      try {
        value = schema(candidate as never)
        break
      } catch (error) {
        const entry = failingEntry(error, options.independentEntries, candidate)
        if (entry === undefined) throw error
        const id = JSON.stringify(entry)
        const earlier = setAside.get(id)
        const before = earlier === undefined ? valueAtPath(options.previous(), entry) : undefined
        setAside.set(id, {
          entry,
          // The stored value's own failure, not the failure of its replacement.
          // `failingEntry` answers only for a schema failure, which has a path.
          failed: earlier?.failed ?? schemaFailurePath(error) as string,
          kept: before !== undefined,
        })
        // `failingEntry` found the entry inside the candidate, so it is an object.
        // The entry is set to a copy: the previous value is part of a published,
        // frozen value, and a dict resolver writes into the object it resolves.
        candidate = applyPathOp(candidate as Record<string, unknown>, before === undefined
          ? { op: 'unset', path: entry }
          : { op: 'set', path: entry, value: structuredClone(before) })
      }
    }
    // Before any entry is reported: a refusal here is judged for the whole
    // section, and the caller reports that instead.
    try {
      options.validate?.(value, 'stored')
    } catch (error) {
      throw new StoredSectionRefusal(error)
    }
    for (const { entry, failed, kept } of setAside.values()) {
      // Only paths: a schema message quotes the rejected value.
      this.ctx.logger.error(
        'settings: the stored "%s" entry at %s is invalid at %s and %s until a write or a document change corrects it',
        ns,
        entry.reduce((prefix, segment) => `${prefix}.${segment}`, '$'),
        failed,
        kept ? options.kept : 'is left out',
      )
    }
    return { value, setAside: [...setAside.values()].map(({ entry }) => entry) }
  }

  /**
   * Resolve a namespace's first value. A stored section that fails either
   * rejects the registration or, under `invalidStored: 'base'`, is left out
   * of the resolution and reported.
   */
  private resolveAtRegistration<T>(
    ns: SettingsNamespace,
    schema: z<T>,
    options: SettingsRegisterOptions<T> | undefined,
  ): StoredResolution<T> {
    try {
      return this.resolveStored(ns, schema, {
        base: options?.base,
        validate: options?.validate,
        independentEntries: options?.independentEntries ?? [],
        // No stored value resolved before this one, so an entry falls back to
        // what the composition layer alone resolves to. A composition layer
        // that fails by itself throws here and rejects the registration.
        previous: () => schema(options?.base as never),
        kept: 'resolves from its composition defaults',
      })
    } catch (error) {
      // The registering owner receives its own failure, not the wrapper.
      if (options?.invalidStored !== 'base') throw error instanceof StoredSectionRefusal ? error.cause : error
      // The composition layer must resolve by itself: when it does not, the
      // stored section is not what is wrong, and this throws that failure.
      const value = this.resolve(schema, options.base, undefined, 'stored', options.validate)
      // Only where it failed: schema and owner messages may quote a stored credential.
      this.ctx.logger.error(
        'settings: the stored "%s" section is invalid%s and is ignored until a write or a document change corrects it;'
        + ' the namespace resolves from its composition defaults',
        ns,
        storedFailureSite(error),
      )
      return { value, setAside: [] }
    }
  }

  /**
   * Advance a namespace's revision when its RAW section changed, and announce
   * it. Deliberately independent of {@link commit}'s resolved-value equality:
   * storing an override equal to the composition base leaves the resolved
   * value alone but changes what the document says, which is exactly what a
   * configuration surface must re-read.
   */
  private bumpRevision(registration: SettingsRegistration, before: unknown, after: unknown): void {
    if (deepEqualJson(before, after)) return
    registration.revision += 1
    this.emitDocumentUpdated(registration.ns, registration.revision)
  }

  /** Contained fan-out of `settings/document-updated`, mirroring {@link commit}'s. */
  private emitDocumentUpdated(ns: SettingsNamespace, revision: number): void {
    let invariantFailure: unknown
    const args = ['settings/document-updated', ns, revision]
    for (const listener of this.ctx.events.dispatch('emit', args) as Array<(...listenerArgs: unknown[]) => unknown>) {
      try {
        const returned = listener(ns, revision)
        if (returned != null && typeof (returned as PromiseLike<unknown>).then === 'function') {
          void Promise.resolve(returned as PromiseLike<unknown>).then(undefined, () => {
            this.warnListenerFailure(ns)
          })
        }
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === 'INVARIANT') {
          invariantFailure ??= error
          continue
        }
        this.warnListenerFailure(ns)
      }
    }
    if (invariantFailure !== undefined) throw invariantFailure as Error
  }

  /** Commit a resolved value when changed: swap, notify watchers, emit the event. */
  private commit(registration: SettingsRegistration, next: unknown, source: SettingsUpdateSource): void {
    const prev = registration.resolved
    if (deepEqualJson(next, prev)) return
    registration.resolved = next
    for (const watcher of [...registration.watchers]) {
      // Serialize per watcher: invocations of one callback run one at a time
      // in commit order, so a slow stale invocation can never apply after a
      // newer one. Sync throws and async rejections land in the same handler.
      // The activity check runs when the queued invocation would start, so a
      // disposer (or service stop) that ran while it waited prevents the
      // start entirely; started invocations drain at service dispose.
      const segment = watcher.tail
        .then(() => {
          if (!watcher.active || this.isStopped()) return
          return watcher.callback(next as never, prev as never)
        })
        .then(() => undefined, () => {
          this.warnWatcherFailure(registration.ns)
        })
      watcher.tail = segment
      this.pendingTails.add(segment)
      void segment.then(() => this.pendingTails.delete(segment))
    }
    // Fan the event out one listener at a time (the plain emit stops at the
    // first throwing listener, starving the rest). Invariant violations are
    // harness-fatal by design and rethrow after every listener ran; any other
    // failure is contained so one broken observer cannot wedge the commit
    // path (and, through it, a provider's reload loop).
    let invariantFailure: unknown
    const args = ['settings/updated', registration.ns, next, prev, source]
    for (const listener of this.ctx.events.dispatch('emit', args) as Array<(...listenerArgs: unknown[]) => unknown>) {
      try {
        const returned = listener(registration.ns, next, prev, source)
        if (returned != null && typeof (returned as PromiseLike<unknown>).then === 'function') {
          // An emit listener may still be an async function; its rejection
          // cannot reach the synchronous INVARIANT rethrow below, so it is
          // contained here instead of becoming an unhandled rejection.
          void Promise.resolve(returned as PromiseLike<unknown>).then(undefined, () => {
            this.warnListenerFailure(registration.ns)
          })
        }
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === 'INVARIANT') {
          invariantFailure ??= error
          continue
        }
        this.warnListenerFailure(registration.ns)
      }
    }
    if (invariantFailure !== undefined) throw invariantFailure as Error
  }

  /** Contained-watcher diagnostic shared by the sync and async failure paths. */
  private warnWatcherFailure(ns: SettingsNamespace): void {
    // Callbacks receive unredacted values; their error text is not safe to log.
    this.ctx.logger.warn('settings: watcher for "%s" failed', ns)
  }

  /** Contained-listener diagnostic shared by the sync and async failure paths. */
  private warnListenerFailure(ns: SettingsNamespace): void {
    this.ctx.logger.warn('settings: a settings/updated listener for "%s" failed', ns)
  }
}

/**
 * Value mirror of the `FiberState` members {@link isUnloading} compares
 * against: a const enum has no runtime object to import, and the value is
 * needed at runtime (same rationale as the CLI boot driver's mirror).
 */
const FIBER_DISPOSED = 4
const FIBER_UNLOADING = 5

/** Whether the consumer's own fiber is tearing down (not just losing the settings service). */
function isUnloading(ctx: Context): boolean {
  const state: number = ctx.fiber.state
  return state === FIBER_UNLOADING || state === FIBER_DISPOSED
}

/** Hooks a consumer hands to {@link installSettingsSection}. */
export interface SettingsSectionHooks<T> {
  /**
   * Receive the active configuration source: the resolved settings scope
   * while one is attached, the composition entry otherwise. Called before
   * the matching `onChange` at attach and at detach.
   * @param current - thunk returning the currently authoritative value.
   */
  setSource(current: () => T): void
  /**
   * Re-judge anything derived from the source — registration-level facts,
   * memoized resolutions — after an attach, a detach, or a committed change.
   */
  onChange(): void
  /**
   * Reject a resolved section this consumer could not act on, for constraints
   * its schema cannot express. See {@link SettingsRegisterOptions.validate}.
   * @param value - the resolved section, schema-valid by construction.
   * @param origin - whether a write or a stored section produced the value.
   */
  validate?: (value: T, origin: SettingsValueOrigin) => void
  /**
   * Dicts whose stored entries fail the schema one at a time. See
   * {@link SettingsRegisterOptions.independentEntries}.
   */
  independentEntries?: readonly (readonly string[])[]
}

/**
 * Install the canonical optional-settings consumer wiring: while a settings
 * service exists, register `ns` with the consumer's composition entry as the
 * `base` layer and point the source thunk at the resolved scope; when the
 * service goes away (disposal, provider reload), fall back to the entry so
 * the consumer keeps working exactly as composed. A stored section that is
 * already invalid at attach leaves the consumer on its entry as well, with the
 * namespace registered so a write or a corrected document reaches it
 * ({@link SettingsRegisterOptions.invalidStored} `base`). The registration
 * rides the scoped fiber, so no settings service ever mounted means none of
 * this runs.
 * @param ctx - consumer plugin context owning the wiring.
 * @param ns - the consumer-owned settings namespace.
 * @param schema - schema resolving the namespace (typically the plugin Config).
 * @param entry - the consumer's composition entry config, used as `base`.
 * @param hooks - source sink and change notification.
 */
export function installSettingsSection<T>(
  ctx: Context,
  ns: SettingsNamespace,
  schema: z<T>,
  entry: T,
  hooks: SettingsSectionHooks<T>,
): void {
  ctx.inject(['settings'], (sctx) => {
    const scope = sctx.settings.register(ns, schema, {
      base: entry,
      invalidStored: 'base',
      ...hooks.validate === undefined ? {} : { validate: hooks.validate },
      ...hooks.independentEntries === undefined ? {} : { independentEntries: hooks.independentEntries },
    })
    hooks.setSource(() => scope.get())
    sctx.effect(() => () => {
      // This disposer runs for two different reasons. A settings provider
      // detaching leaves the consumer running, so it must fall back to its
      // composition entry and re-judge what it derived. The consumer's own
      // unload runs it too — and there `onChange` would re-register routes
      // and touch resources the teardown is releasing, so the fallback is
      // pointless and the notification actively harmful.
      if (isUnloading(ctx)) return
      hooks.setSource(() => entry)
      hooks.onChange()
    })
    hooks.onChange()
    scope.watch(() => {
      // A stored change landing while the consumer unloads reaches the watcher
      // before the registration is released, and `onChange` is exactly as
      // harmful here as in the disposer above: it re-registers routes against
      // a fiber whose resources are being let go.
      if (isUnloading(ctx)) return
      hooks.onChange()
    })
  })
}

export default SettingsProvider
