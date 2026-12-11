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
   * The key to send now: the inlined value, else the store value cached
   * under the reference configured now, else the launch environment; empty
   * when none answers.
   * @returns the key to send, possibly empty.
   */
  current(): string
  /**
   * Re-read the store under the current reference. A failure of the latest
   * read drops the cached value and warns, so the launch environment answers
   * when no key is inlined, until a later refresh succeeds. Nothing retries
   * the read; the provider plugin calls this when its settings section
   * commits.
   */
  refresh(): void
}

/** The configuration field that names a search provider's credential reference. */
export interface ProviderKeyRefSection {
  /** The credential reference the key resolves through; `undefined` when unset. */
  readonly apiKeyEnv?: string
}

/**
 * Build the check that refuses a configured `apiKeyEnv` a provider must not
 * hold: one outside the seam's grammar, which names no stored credential, or
 * one with the form of a credential (`hasCredentialForm`), which is the
 * credential typed where its name belongs. A provider calls the check on its
 * composition entry at load and passes it as its settings section's
 * `validate`, so a write is refused, a composition entry fails to load, and a
 * stored section is set aside. The message omits the value, because it may be
 * the credential.
 * @param plugin - the provider plugin's registered name, which prefixes the message.
 * @returns a check that throws an Error when `apiKeyEnv` is set and `isUsableCredentialRefName` refuses it.
 */
export function providerKeyRefCheck(plugin: string): (section: ProviderKeyRefSection) => void {
  return (section) => {
    if (section.apiKeyEnv === undefined || isUsableCredentialRefName(section.apiKeyEnv)) return
    throw new Error(
      `${plugin}: apiKeyEnv must be a credential reference name, not the credential itself: letters, digits, and`
      + ' underscores, not starting with a digit, and without the form of a credential, which a name in one letter'
      + ' case with underscores between words shorter than 32 characters never has; the value is omitted',
    )
  }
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
 * The cached store value belongs to one reference and to the latest read.
 * `current()` uses it only while that reference is the configured one, and a
 * refresh under another reference drops it before reading, so the key of a
 * previous reference never answers for the current one. While a re-read under
 * the same reference is pending, the cached value keeps answering. Only the
 * latest read changes the cache: its value replaces the cached one, its
 * failure drops the cached one and warns, and an earlier read that settles
 * later changes nothing and does not warn. Subscribed through the plugin's
 * own context, so it is disposed with the plugin.
 * @param ctx - the provider plugin's context.
 * @param options - where the inlined key and the reference come from.
 * @returns the source the provider reads its key from at each call.
 */
export function providerKeySource(ctx: Context, options: ProviderKeyOptions): ProviderKeySource {
  let stored: string | undefined
  let storedUnder: string | undefined
  let reads = 0
  let warnedUnusable: string | undefined
  const readStore = async (ref: string): Promise<string | undefined> => {
    const credentials = ctx.get('credentials')
    return credentials !== undefined && isUsableCredentialRefName(ref)
      ? (await credentials.resolve(credentialRef(ref)))?.value
      : undefined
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
    const read = ++reads
    if (ref !== storedUnder) {
      stored = undefined
      storedUnder = ref
    }
    readStore(ref).then((value) => {
      if (read === reads) stored = value
    }, (error: unknown) => {
      if (read !== reads) return
      stored = undefined
      ctx.logger.warn(`${options.plugin}: resolving credential "${ref}" failed; its stored value is not used until a later read succeeds`)
      ctx.logger.warn(error)
    })
  }
  const environment = (ref: string): string | undefined => {
    return hasCredentialForm(ref) ? undefined : launchEnvironmentOf(ctx).get(ref)?.value
  }
  ctx.on('credentials/reference-updated', (ref) => {
    if (ref === options.ref()) refresh()
  })
  refresh()
  return {
    current: () => {
      const inline = options.inline()
      if (inline !== undefined) return inline
      const ref = options.ref()
      return (ref === storedUnder ? stored : undefined) ?? environment(ref) ?? ''
    },
    refresh,
  }
}
