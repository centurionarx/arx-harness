/**
 * Models settings page store: one snapshot joining the configurable-provider
 * directory (`llm.providers`), the settings namespaces (shared settings mirror),
 * and the referenced credentials (`credentials.describe`). The host stays the
 * single fact source — every mutation writes through the wire and the page
 * re-renders from the next describe, pushed or refetched.
 */

import type {
  ConfigurableProviderView, CredentialView, IApiClient, RpcResponse, SettingsNamespaceView,
} from '@arx-ai/arx-api-remotes/client'
import type { SnapshotStore } from '@arx-ai/arx-client-runtime/client'
import { createSnapshotStore } from '@arx-ai/arx-client-runtime/client'
import type { SettingsDescribeFace } from '@arx-ai/arx-client-ui-settings/client'
import type { SettingsSchemaOperations } from './schema-operations.ts'
import { entryFormatOf } from './model-catalog.ts'

/** Provider names compared as a reader scans them: letters, not character codes. */
export const BY_NAME = new Intl.Collator(undefined, { sensitivity: 'base' })

/**
 * Any route key walks a dict schema to the same profile node, so the lookup
 * names one that cannot collide with a configured route.
 */
const PROBE_ROUTE = '\u0000probe'

/** One provider row the page renders. */
export interface ProviderRow {
  /** The directory entry (route id, display name, settings address, live state). */
  entry: ConfigurableProviderView
  /** Whether any layer configures this provider (its profile resolves). */
  configured: boolean
  /** Whether the user layer alone carries the profile (removal restores the base). */
  removable: boolean
  /** The credential reference the resolved profile names, when one does. */
  apiKeyEnv: string | undefined
  /** Credential state for {@link apiKeyEnv}, once described. */
  credential: CredentialView | undefined
}

/** Page snapshot. */
export interface ModelsSettingsState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  /** Whole-load failure text; row-level write failures stay in the editor. */
  error: string | null
  /** Credential enrichment failure; provider/settings rows remain usable. */
  credentialError: string | null
  /** Whether the settings provider accepts writes. */
  writable: boolean
  /** Every configurable provider joined with its configured/credential state. */
  rows: readonly ProviderRow[]
  /** Namespace views by ns, for the editor's schema/layers/secrets. */
  namespaces: ReadonlyMap<string, SettingsNamespaceView>
}

/**
 * Human text for a rejected wire call. A transport failure rejects with an
 * Error; a host or a runtime can reject with anything, and the page still has
 * to say something.
 * @param error - the rejection value.
 * @returns the message to show.
 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The value of a unary wire reply, or its refusal as an error carrying the
 * Host's message.
 * @param reply - a pending unary reply.
 * @returns the reply's value.
 */
export async function answered<T>(reply: Promise<RpcResponse<T>>): Promise<T> {
  const response = await reply
  if (!response.result.ok) throw new Error(response.result.error.message)
  return response.result.value
}

/**
 * Whether a settings namespace value configures one provider route under
 * `providers`. Namespace values cross the wire untyped.
 * @param value - the namespace value from the settings view.
 * @param provider - provider route id.
 * @returns whether `providers.<provider>` is present.
 */
export function configuresProvider(value: unknown, provider: string): boolean {
  if (typeof value !== 'object' || value === null) return false
  const rows = (value as { providers?: unknown }).providers
  return typeof rows === 'object' && rows !== null && provider in rows
}

/**
 * Derive the conventional credential reference for a provider route: the v1
 * page never asks for an environment-variable name, so a typed key stores
 * under this derived reference and the profile records it as `apiKeyEnv`.
 * @param provider - provider route id (e.g. `anthropic`, `minimax-cn`).
 * @returns the derived reference name (e.g. `MINIMAX_CN_API_KEY`).
 */
export function deriveKeyRef(provider: string): string {
  return `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
}

/**
 * The wire protocols a hand-declared route may name, read out of the owning
 * namespace's own schema. This stays a schema read rather than a wire field so
 * the choices the page offers cannot drift from the ones the adapter accepts:
 * both come from the same `Config`.
 * @param namespace - the namespace view whose schema declares the profile shape.
 * @param schema - settings schema operations.
 * @returns the protocol identifiers, or an empty list when the schema has none.
 */
export function protocolChoices(
  namespace: SettingsNamespaceView | undefined,
  schema: SettingsSchemaOperations,
): string[] {
  if (namespace === undefined) return []
  const node = schema.nodeAtPath(schema.rehydrate(namespace.schema), ['providers', PROBE_ROUTE, 'api'])
  const list = (node as { type?: string; list?: readonly { value?: unknown }[] } | undefined)
  if (list?.type !== 'union' || list.list === undefined) return []
  return list.list.map(entry => entry.value).filter((value): value is string => typeof value === 'string')
}

/** The credential reference a resolved profile names (its `apiKeyEnv` field). */
function apiKeyEnvOf(
  namespace: SettingsNamespaceView | undefined,
  path: readonly string[],
  schema: SettingsSchemaOperations,
): string | undefined {
  if (namespace === undefined) return undefined
  const profile = schema.getPath(namespace.value, path)
  if (typeof profile !== 'object' || profile === null) return undefined
  const ref = (profile as { apiKeyEnv?: unknown }).apiKeyEnv
  return typeof ref === 'string' && ref.length > 0 ? ref : undefined
}

/** The models settings page controller (one per settings surface). */
export class ModelsSettingsStore {
  /** The snapshot the section renders from (uSES-safe store). */
  readonly store: SnapshotStore<ModelsSettingsState> = createSnapshotStore<ModelsSettingsState>({
    status: 'idle', error: null, credentialError: null, writable: false, rows: [], namespaces: new Map(),
  })

  /** Latest load wins; an older response never overwrites a newer one. */
  private generation = 0

  /**
   * @param api - the wire face (credentials/llm domains, and settings writes).
   * @param describeFace - the shared mirror's describe face (namespace views and writability).
   */
  constructor(
    private readonly api: Pick<IApiClient, 'settings' | 'credentials' | 'llm'>,
    private readonly schema: SettingsSchemaOperations,
    private readonly describeFace: SettingsDescribeFace,
  ) {}

  /**
   * Refresh the whole page snapshot: the provider directory and the mirror's
   * settings answer in parallel, then one batched credential describe over
   * every referenced ref. Provider failure or absence of an initial settings
   * answer keeps the last good rows and surfaces an error; a failed settings
   * refresh reuses the mirror's held view.
   * @returns nothing; the snapshot carries the outcome.
   */
  async load(): Promise<void> {
    const generation = ++this.generation
    this.store.update((s) => { s.status = 'loading'; s.error = null })
    let providers: ConfigurableProviderView[]
    let writable: boolean
    let views: readonly SettingsNamespaceView[]
    try {
      const [providersResponse] = await Promise.all([
        this.api.llm.providers({}),
        this.describeFace.ensure(),
      ])
      if (!providersResponse.result.ok) throw new Error(providersResponse.result.error.message)
      const mirrored = this.describeFace.getSnapshot()
      if (mirrored.view === undefined) {
        throw new Error(mirrored.error ?? 'settings are unavailable in this browser')
      }
      providers = providersResponse.result.value.providers
      writable = mirrored.view.writable
      views = mirrored.view.namespaces
    } catch (error) {
      if (generation !== this.generation) return
      this.store.update((s) => {
        s.status = 'error'
        s.error = error instanceof Error ? error.message : String(error)
      })
      return
    }
    const namespaces = new Map(views.map(view => [view.ns, view]))
    const rows: ProviderRow[] = providers.map((entry) => {
      const namespace = namespaces.get(entry.settingsNs)
      const configured = namespace !== undefined
        && (entry.settingsPath.length === 0 || this.schema.getPath(namespace.value, entry.settingsPath) !== undefined)
      const removable = namespace !== undefined
        && entry.settingsPath.length > 0
        && this.schema.hasPath(namespace.user, entry.settingsPath)
        && !this.schema.hasPath(namespace.base, entry.settingsPath)
      return {
        entry,
        configured,
        removable,
        apiKeyEnv: apiKeyEnvOf(namespace, entry.settingsPath, this.schema),
        credential: undefined,
      }
    })
    const refs = [...new Set(rows.flatMap(row => row.apiKeyEnv === undefined ? [] : [row.apiKeyEnv]))]
    let credentials: Record<string, CredentialView> = {}
    let credentialError: string | null = null
    if (refs.length > 0) {
      try {
        const response = await this.api.credentials.describe({ refs })
        // Credential state is an enrichment for the Models page: neither a
        // business rejection nor a transport failure fails the load. The
        // onboarding projection below retains the failure distinction.
        if (response.result.ok) credentials = response.result.value.credentials
        else credentialError = response.result.error.message
      } catch (error) {
        credentialError = messageOf(error)
      }
    }
    if (generation !== this.generation) return
    this.store.update((s) => {
      s.status = 'ready'
      s.error = null
      s.credentialError = credentialError
      s.writable = writable
      s.rows = rows.map(row => ({
        ...row,
        ...row.apiKeyEnv !== undefined && credentials[row.apiKeyEnv] !== undefined
          ? { credential: credentials[row.apiKeyEnv] }
          : {},
      }))
      s.namespaces = namespaces
    })
  }

  /**
   * Remove the stored entries the Host set aside, with one write per namespace
   * that holds every path of that namespace: the Host validates the stored
   * section whole, so a write that leaves one of them is refused. Each write
   * carries the revision its paths were read at, so an entry corrected in the
   * document since then is kept and the write is refused as a conflict. Each
   * answer is folded into the shared settings view, and the page snapshot is
   * rebuilt from that view on either outcome. No credential is removed: the
   * reference such an entry names is not readable. A stored entry that passes
   * the schema but fails the namespace owner's check is not set aside, so it
   * is not in `entries`; it blocks the removal only when that owner judges
   * entries the write leaves unchanged.
   * @param entries - the entries to remove, by namespace.
   * @returns the first failure, or undefined once every write landed.
   */
  async removeSetAside(entries: readonly SetAsideEntries[]): Promise<SetAsideRemovalFailure | undefined> {
    let failure: SetAsideRemovalFailure | undefined
    try {
      for (const { ns, revision, paths } of entries) {
        const response = await this.api.settings.mutate({
          ns,
          ops: paths.map(path => ({ op: 'unset', path: [...path] })),
          expectedRevision: revision,
        })
        if (!response.result.ok) {
          failure = removalFailure(response.result.error)
          break
        }
        this.describeFace.acceptView(response.result.value)
      }
    } catch (error) {
      failure = { kind: 'failed', message: messageOf(error) }
    }
    await this.load()
    return failure
  }
}

/**
 * Why a removal of set-aside entries stopped. `conflict` is a stored section
 * that changed after its paths were read. `rejected` is the Host refusal of
 * the write, which names no cause over the wire. `failed` carries the message
 * of any other refusal or of a transport failure.
 */
export type SetAsideRemovalFailure =
  | { kind: 'conflict' }
  | { kind: 'rejected' }
  | { kind: 'failed'; message: string }

function removalFailure(error: { code: string; message: string }): SetAsideRemovalFailure {
  if (error.code === 'settings-conflict') return { kind: 'conflict' }
  if (error.code === 'settings-rejected') return { kind: 'rejected' }
  return { kind: 'failed', message: error.message }
}

/** The stored entries of one namespace that fail its schema. */
export interface SetAsideEntries {
  /** Namespace whose stored section holds the entries. */
  ns: string
  /** Revision of the stored section the paths were read at; sent with their removal. */
  revision: number
  /** Path of each entry from the section root. */
  paths: readonly (readonly string[])[]
}

/**
 * The stored entries the Host reports as set aside, for the namespaces the
 * provider directory addresses. Such an entry can be absent from every layer
 * of its namespace view, so a hand-declared route among them has no row and a
 * catalog route reads as unconfigured; the path list is what tells the page
 * the document still holds them.
 * @param state - the page snapshot.
 * @returns one item per namespace that has such entries, in namespace order.
 */
export function setAsideEntries(state: ModelsSettingsState): SetAsideEntries[] {
  const addressed = new Set(state.rows.map(row => row.entry.settingsNs))
  return [...state.namespaces.values()].flatMap(namespace =>
    addressed.has(namespace.ns) && namespace.setAside !== undefined && namespace.setAside.length > 0
      ? [{ ns: namespace.ns, revision: namespace.revision, paths: namespace.setAside }]
      : [])
}

/**
 * Whether a joined row can serve model requests as it stands: the route is
 * registered with the adapter registry, and whatever credential its resolved
 * profile names is stored. A profile naming no reference authenticates through
 * the provider's own path (the Bedrock chain, Vertex ADC, a gateway that needs
 * nothing), as does a live route with no settings address at all, so neither
 * owes this page a key.
 * @param row - one joined provider row.
 * @returns whether the user already has this provider to talk to.
 */
export function providerUsable(row: ProviderRow): boolean {
  if (!row.entry.active) return false
  if (row.apiKeyEnv === undefined) return true
  return row.credential?.configured === true
}

/** What a user without a usable provider can add, read from the provider directory. */
export interface ProviderOffer {
  /** Providers the key-bearing adapter ships in its own catalog. */
  hosted: number
  /** Whether a route can be declared for a service with an OpenAI-compatible API. */
  compatible: boolean
  /** Display names of the routes that sign in through a host command-line tool, by name. */
  commandLine: readonly string[]
}

/**
 * Read what the page can add from the same join it renders: the catalog
 * providers of the key-bearing adapter, whether a route can be declared by
 * hand, and each command-line route by name. A namespace with no curated
 * layout contributes nothing, as it gets no card on the page either.
 * @param state - the page snapshot.
 * @param schema - settings schema operations.
 * @returns the offer; empty where the directory lists nothing.
 */
export function providerOffer(state: ModelsSettingsState, schema: SettingsSchemaOperations): ProviderOffer {
  let hosted = 0
  const commandLine = new Set<string>()
  for (const row of state.rows) {
    const format = entryFormatOf(row.entry.settingsNs)
    // A hand-declared route is one the user already added, not one on offer.
    if (format === 'pi-ai' && row.entry.declared !== true) hosted += 1
    else if (format === 'agent-cli') commandLine.add(row.entry.displayName)
  }
  return {
    hosted,
    compatible: protocolChoices(state.namespaces.get('llm-pi-ai'), schema).length > 0,
    commandLine: [...commandLine].sort((a, b) => BY_NAME.compare(a, b)),
  }
}
