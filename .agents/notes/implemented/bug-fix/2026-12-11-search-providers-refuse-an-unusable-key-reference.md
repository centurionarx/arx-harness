# Agent Note: Search providers refuse an unusable key reference

Status: implemented

## Problem

After [a reference field refuses a value with the form of a credential](2026-12-11-credential-form-in-a-reference-field.md), the pi-ai adapter refused an `apiKeyEnv` outside the reference grammar or with the form of a credential, but `web-search-exa` and `web-search-perplexity` accepted any string there. A settings write of such a value was stored in `settings.yaml`, the provider resolved no key through it, and the key source logged a warning. The writer got no error, and the provider stayed without a key until someone found the warning and corrected the document. A composition entry with such a value loaded, and a value outside the grammar was still looked up in the launch environment.

## Decision

- [`providerKeyRefCheck(plugin)`](../../../../packages/web/web/src/provider-key.ts), exported by `@arx-ai/arx-web`, returns a check that throws when a section's `apiKeyEnv` is set and `isUsableCredentialRefName` refuses it. The message names the plugin and the field, states the grammar, and omits the value. Both shipped providers and the pi-ai adapter name the field `apiKeyEnv`, and one check used in both places of a provider keeps the two providers' wiring free of a repeated block.
- [`web-search-exa`](../../../../packages/web/web-search-exa/src/index.ts) and [`web-search-perplexity`](../../../../packages/web/web-search-perplexity/src/index.ts) use the check in three places, as the pi-ai adapter refuses a route:
  - on the composition entry at the start of `apply`, so a composition entry that holds such a value fails to load before the provider registers or reads a credential;
  - as the settings section's `validate` for a `write`, so `update`, `replace`, and `mutate` reject the value and nothing is stored;
  - from the same `validate` for a `stored` section, so the settings seam ignores the section as refused by the owner's validation. At registration the provider runs over its composition entry, and after an external edit it keeps its last good section. The seam's error names the namespace and omits the provider's message. The descriptor's `setAside` lists only independent entries, so it does not list such a section, and a configuration surface that reads `setAside` does not see it.
- The refusal covers a value outside the grammar as well as one with the form of a credential, because the pi-ai adapter refuses both through the same predicate and a name outside the grammar can name no stored credential.
- [`providerKeySource`](../../../../packages/web/web/src/provider-key.ts) keeps its own check: it does not use a reference with the form of a credential and does not ask the store about one outside the grammar. The shipped providers never reach that branch; it applies to a provider that binds the key source without that check, because the key source is the operation that resolves the key.

## Alternatives considered

**Keep storing the value and warning.** This is the previous behavior. The writer receives no error, and a provider that was working before the write loses its key until the document is corrected.

**Refuse only a value with the form of a credential.** A value outside the grammar, such as a key with hyphens, would still be stored and still looked up in the launch environment, and the pi-ai adapter would refuse a value that a search provider accepts.

**Admit a stored section and drop only `apiKeyEnv`.** The pi-ai adapter leaves out one route and serves the others, because each route is served by itself. A search provider has one section and one key, and dropping only the field would resolve the key under the default reference without an error that says why. Ignoring the whole section uses the seam's existing report, which omits the value.

**Check inside `providerKeySource` and throw from there.** The key source runs after the provider registered and has no caller to refuse at a settings write. The settings section's `validate` is where a write can be refused.

**Remove the key source's own check.** The shipped providers no longer reach it, but `providerKeySource` is exported for any search provider, and the check costs one predicate call.

## Consequences

- A settings write of an unusable `apiKeyEnv` fails. An in-process caller of the settings service receives the provider's message; a client of the API proxy receives the proxy's fixed `settings-rejected` sentence, which names no field. A composition entry with one fails to load, which stops the composition, as an invalid pi-ai route does. A stored section with one is ignored with the seam's error: at startup the provider resolves its key under the composition entry's reference, `EXA_API_KEY` or `PERPLEXITY_API_KEY` in the shipped bundle, and after an external edit under the reference of its last good section.
- A value that loaded before can now stop a composition, and a stored section that was admitted before is now ignored with its other fields. An empty `apiKeyEnv` is refused as well, as in the pi-ai adapter.
- While the stored section holds such a value, a write to the namespace that keeps it is refused, with the message described above, because a write resolves the section whole; a write that replaces `apiKeyEnv`, or an edit of `settings.yaml`, corrects it.
- The Web settings page has no input for `apiKeyEnv`; a write from another client receives the refusal. After a stored section is ignored, the page shows the key input for the reference the provider resolves: the composition entry's at startup, and the last good section's after an external edit.
- The [settings tests](../../../../packages/web/web-search-exa/tests/settings.spec.ts) of both providers pin, for a value outside the grammar and for one with the form of a credential, that a composition entry fails to load without reading a credential, that a write is refused and changes nothing, that a stored section is ignored at startup so that the key resolves under the composition entry's reference and a write that keeps the value is refused while one that replaces it succeeds, and that an external edit keeps the last good section and its reference; no message, log line, or redacted read holds the value. The [key-source tests](../../../../packages/web/web/tests/provider-key.spec.ts) pin the message and the accepted names.
