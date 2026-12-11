/**
 * The key a search provider resolves through a credential reference. An
 * inlined value wins; otherwise the managed credential store, then every
 * launch-environment layer — the product trusts the project it is launched
 * in. The store answers asynchronously, so its value is cached here and
 * refreshed on every commit that can change it, which keeps a provider's
 * `available()` the cheap synchronous answer the seam requires.
 * @module @arx-ai/arx-web/provider-key
 */

import type { Context } from '@arx-ai/cordis'
import { credentialRef, hasCredentialForm, isUsableCredentialRefName } from '@arx-ai/arx-credentials'
import { launchEnvironmentOf } from '@arx-ai/arx-launch-environment'

/** What a provider plugin hands {@link providerKeySource}. */
export interface ProviderKeyOptions {
  /** The plugin's registered name, which prefixes its diagnostics. */
  readonly plugin: string
  /** The key inlined in the current configuration, when one is. */
  inline(): string | undefined
  /** The credential reference the current configuration names. */
  ref(): string
}

/** The live key answer of one provider. */
export interface ProviderKeySource {
  /**
   * The key as of the last refresh: the inlined value, else the cached store
   * value, else the launch environment; empty when none answers.
   * @returns the key to send, possibly empty.
   */
  current(): string
  /**
   * Re-read the store under the current reference. A failure warns and leaves
   * the launch environment answering until a later refresh succeeds; the
   * provider plugin calls this when its settings section commits.
   */
  refresh(): void
}

/**
 * Bind a provider's key to the credential seam and the launch environment.
 * The store is re-read at once, on every `refresh()`, and whenever a
 * credential is written under the watched reference; a reference outside the
 * seam's grammar can never have been stored, so it skips the store. A
 * reference with the form of a credential (`hasCredentialForm`) is not used
 * at all: it skips the store and the launch environment, and a warning that
 * omits it is logged once for each such reference, again only after the
 * configured reference has changed. The store-failure warning quotes the
 * reference the store was asked about, so it never quotes a reference that
 * skipped the store.
 *
 * The cached store value belongs to one reference and one read. A refresh
 * under another reference drops the cached value before reading, so a failed
 * or pending read never leaves the previous reference's key answering, and
 * only the latest read writes the cache, so reads that settle out of order
 * cannot restore an older answer. Subscribed through the plugin's own
 * context, so it is disposed with the plugin.
 * @param ctx - the provider plugin's context.
 * @param options - where the inlined key and the reference come from.
 * @returns the source the provider reads its key from at each call.
 */
export function providerKeySource(ctx: Context, options: ProviderKeyOptions): ProviderKeySource {
  let stored: string | undefined
  let storedUnder: string | undefined
  let reads = 0
  let warnedUnusable: string | undefined
  const readStore = async (ref: string): Promise<void> => {
    const read = ++reads
    if (ref !== storedUnder) {
      stored = undefined
      storedUnder = ref
    }
    const credentials = ctx.get('credentials')
    const value = credentials !== undefined && isUsableCredentialRefName(ref)
      ? (await credentials.resolve(credentialRef(ref)))?.value
      : undefined
    if (read === reads) stored = value
  }
  const refresh = (): void => {
    // The warnings name the reference the store was asked about, which passed
    // both checks, or nothing; the configured reference may have changed since.
    const ref = options.ref()
    if (!hasCredentialForm(ref)) {
      warnedUnusable = undefined
    } else if (ref !== warnedUnusable) {
      warnedUnusable = ref
      ctx.logger.warn(
        `${options.plugin}: the configured credential reference has the form of a credential and is not used;`
        + ' it is omitted here. A name in one letter case with underscores between words shorter than 32'
        + ' characters never has that form',
      )
    }
    readStore(ref).catch((error: unknown) => {
      ctx.logger.warn(`${options.plugin}: resolving credential "${ref}" failed; the launch environment answers until it succeeds`)
      ctx.logger.warn(error)
    })
  }
  const environment = (): string | undefined => {
    const ref = options.ref()
    return hasCredentialForm(ref) ? undefined : launchEnvironmentOf(ctx).get(ref)?.value
  }
  ctx.on('credentials/reference-updated', (ref) => {
    if (ref === options.ref()) refresh()
  })
  refresh()
  return {
    current: () => options.inline() ?? stored ?? environment() ?? '',
    refresh,
  }
}
