# @arx-ai/arx-web

The **`WebRuntime`** (`ctx.web`) defines WHAT web access the harness has — search the web, fetch a URL — over multiple providers, without binding the model contract to one vendor's API shape.

This package owns the Service Definition role of the web capability. Unlike shell/fs it spans two operations (search and fetch) on one seam, with potentially multiple providers each:

| Package | Role |
|---|---|
| `@arx-ai/arx-web` (this) | Service Definition: the service, provider registries, selection policy, request/result vocabulary, the `WebError` taxonomy |
| `@arx-ai/arx-web-search-exa` | Search provider: Exa |
| `@arx-ai/arx-web-search-perplexity` | Search provider: Perplexity |
| `@arx-ai/arx-web-fetch-http` | Fetch provider: anonymous public HTTP(S) |
| `@arx-ai/arx-tool-web` | Consumer: the model-facing `web_search` / `web_fetch` tool schemas over `ctx.web` |

Search and fetch share no request schema and no business logic, but they are deliberately one seam: `ctx.web` is a single web-access middle layer with one provider-selection policy owner, one abort/error vocabulary, and one product-facing "how this harness reaches the web" config surface. The `Search`/`Fetch` method pairs are deliberately parallel.

## Service API (`ctx.web`)

| Member | Semantics |
|---|---|
| `registerSearchProvider(provider)` / `registerFetchProvider(provider)` | Register a backend. Throws `WebError` `WEB_DUPLICATE_PROVIDER` on a duplicate id within that capability kind. Returns a disposer. Disposed with the calling fiber. |
| `search(request, signal?)` | Resolve the search provider and run one search. Enforces `request.maxResults` on the result (truncates `sources[]`, sets `truncated`). Throws `WebError` when the capability cannot run. |
| `fetch(request, signal?)` | Resolve the fetch provider and retrieve one URL. A non-2xx response is a result, not a throw. Throws `WebError` for failures to safely retrieve or represent the resource. |
| `registerConfigurableSearchProviders(entries)` | Declare search providers a settings section configures: each entry names the provider id, a display name, and the namespace and path where its profile lives. All-or-nothing — invalid metadata throws `WEB_INVALID_DIRECTORY`, a provider any registration already declares throws `WEB_DUPLICATE_DIRECTORY`. Returns a handle that withdraws the entries and can `replace` them atomically; disposed with the fiber. |
| `listSearchProviders()` / `listConfigurableSearchProviders()` | Registered search providers with their `available()` answer; declared directory entries. Both return detached copies in registration order. |
| `searchSelection()` | The search selection as the next `search()` would resolve it — the pinned id, the provider the rules name, or the failure code a call would throw — without running one. |

Providers register **capabilities**, not tools. `arx-tool-web` is the only owner of model-facing names, descriptions, prompt guidance, JSON schemas, and presentation.

## Selection

Selection never depends on registration, config, or HMR order. A capability has an explicit provider id (config `searchProvider`/`fetchProvider`, or env `$ARX_WEB_SEARCH_PROVIDER`/`$ARX_WEB_FETCH_PROVIDER` feeding the same fields), or auto-selects when exactly one usable provider is registered. The `web` settings section resolves the same two fields at runtime, ahead of the environment and the composition entry, so a committed selection is in force at the next call. `search()`/`fetch()` resolve the provider at execution time:

| Situation | Execution |
|---|---|
| configured id registered and `available()` | runs that provider |
| configured id not registered | `WEB_PROVIDER_CONFIGURED_MISSING` |
| configured id registered but unavailable | `WEB_PROVIDER_CONFIGURED_UNAVAILABLE` |
| no id, exactly one registered usable provider | runs it |
| no id, no usable provider | `WEB_PROVIDER_UNAVAILABLE` |
| no id, multiple usable providers | `WEB_PROVIDER_AMBIGUOUS` |

`searchSelection()` answers these rules without executing, and `web/providers-updated` fires at every search-registry commit — a provider registered or disposed, a directory entry declared, replaced, or withdrawn — so a configuration surface shows the selection and re-reads on change. Fetch publishes neither.

The failure branches throw `WebError`, whose structured code (plus message detail — the missing id, the ambiguous candidate set) is the direct callers route on. A provider's own `available()` is a cheap local check (credential presence, parseable config) that feeds this execution-time selection and **must not make network calls**; `arx-tool-web` never calls it — the tool executes through `ctx.web.search()`/`fetch()` and routes on the thrown codes, so provider selection has one owner.

## Provider helpers

`providerKeySource(ctx, { plugin, inline, ref })` is the one key-resolution policy a search provider binds to: an inlined key wins, then the managed credential store, then every launch-environment layer. The store's answer is cached and re-read at once, on every `refresh()` the provider's settings section triggers, and whenever a credential is written under the watched reference, so `available()` stays a cheap synchronous check. A reference outside the seam's grammar skips the store; a store failure warns with the reference the store was asked about and drops the cached value, so the environment answers when no key is inlined. The cached value answers only while its reference is the configured one, and a refresh under another reference drops it before reading, so the key of a previous reference never answers for the current one. While a re-read under the same reference is pending, the cached value keeps answering. Only the latest read changes the cache; an earlier read that settles later changes nothing and does not warn. A reference with the form of a credential (`hasCredentialForm`) is not used: it skips the store and the launch environment, and a warning that omits it is logged once for each such reference, again only after the configured reference has changed. `providerKeyRefCheck(plugin)` returns a check that refuses an `apiKeyEnv` outside the grammar or with the form of a credential, with a message that names the plugin and the field and omits the value. The shipped search providers call it on their composition entry at load and pass it as their settings section's `validate`, so such a reference never reaches their key source: a settings write is refused, a composition entry fails to load, and a stored section is ignored as refused by the owner's validation, which leaves the provider on its last good section, or on its composition entry at startup, with an error that omits the value. The settings descriptor's `setAside` lists only independent entries, so it does not list such a section. The key source keeps its own check for a provider that does not use it.

`abortableResponse(response, signal)` ties a `fetch` response's body to the caller's signal, so an abort rejects the body read and cancels the transfer even when `fetch` does not deliver it. On Node 22, a request sent with `redirect: 'error'` stops observing its signal at the first garbage collection after the response headers arrive; every credential-bearing provider sends its requests that way, so each one wraps its response before reading it ([rationale](../../../.agents/notes/implemented/bug-fix/2026-12-22-response-bodies-hold-the-caller-signal.md)).

## Vocabulary

`WebSearchRequest` (`query`, `maxResults?`) → `WebSearchResult` (`content?`, `sources[]`, `truncated`); each `WebSearchSource` has a required `url` and optional `title`/`snippet`/`publishedAt` (Perplexity citations may be URL-only). `WebFetchRequest` (`url`) → `WebFetchResult` (final `url`, `statusCode`, `body`, `truncated`); cancellation is a direct optional `AbortSignal` argument to `search()`/`fetch()`. `WebFetchBody` is a CLOSED discriminated union (`html` | `text`) owned here — consumers `switch` to exhaustiveness so a new kind breaks their compilation until handled. See `src/types.ts` for the full contracts and the `WebError` code taxonomy.

## Model Experience

Indirectly, through `arx-tool-web`, which retains bounded normalized provider data or the exact configured-provider, unavailable-provider, no-provider, multiple-provider, and `Error: <message>` failures while this registry contributes no prompt or schema itself.

#### KV Cache effect

No direct invalidation; the named consumer owns any request-prefix changes.

## Known Limitations and Deferred Work

- **Fetch has no observation surface** — search publishes `web/providers-updated`, `listSearchProviders()`, and `searchSelection()`; fetch availability is still observed only by executing `fetch()` and routing the thrown `WebError` codes, and its no-provider failure stays the generic `WEB_PROVIDER_UNAVAILABLE`. The fetch directory follows when a second fetch provider needs configuring.
- **`WebSearchRequest` carries only `query` + `maxResults`** — provider-neutral controls (recency, domain filters, regional hints, search depth) are deferred until Exa and Perplexity can both honor them honestly ([seam Agent Note](../../../.agents/notes/implemented/architecture/2026-06-24-web-capability-seam.md)).
- **`WebFetchBody` has no `pdf` arm** — text-extractable PDF support is named deferred work; the closed union makes adding it a compile-enforced change across the three web packages.
- **`providerKeySource` does not retry a failed store read** — after the latest read fails, the cached key is dropped, and the store is read again when the provider's settings section is attached, committed, or detached, or when a credential is written under the reference. The local credential provider resolves from memory and does not reject, so this needs another provider.
- **Provider-backed page extraction is out of scope of `fetch()`** — a Firecrawl/Tavily-style `web_extract` capability is deferred rather than widening the fetch operation.
