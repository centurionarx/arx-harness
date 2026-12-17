# Agent Note: A stored pi-ai route that cannot be served stays with its route

Status: implemented

## Problem

A `settings.yaml` whose `llm-pi-ai` section held one route that could not be resolved removed every pi-ai route at startup, including the valid ones. Three mechanisms combined.

- [`SettingsProvider.register`](../../../../packages/settings/settings/src/index.ts) rejected the registration when the stored section failed the schema or the owner's `validate`.
- `installSettingsSection` calls `register` inside `ctx.inject(['settings'], ...)`, so the rejection ended only that scoped fiber. The consumer kept running on its composition entry, which in the shipped profiles has no routes, with no registered namespace. Settings writes answered `settings namespace "llm-pi-ai" is not registered`, and a corrected file applied only after a restart.
- The [pi-ai adapter](../../../../packages/llm/llm-pi-ai/src/index.ts) validated the whole profile set as one unit. A stored profile's validity depends on the installed pi-ai catalog: a `modelOverrides` key must name a catalog model, and pi-ai removes model ids between releases (15 ids from 0.86.0 to 0.87.1). The Models page writes `modelOverrides` for a Codex account's roster, so a stored section could stop resolving without anyone editing it.

On the headless CLI the only output was `NO_ADAPTER: no adapter registered for provider "deepseek"` for a valid route, with no reference to the route that failed.

## Decision

- `SettingsRegisterOptions.invalidStored` selects what a failing stored section does at registration. `reject`, the default, keeps the previous behavior for an owner that must not run over configuration it refuses. `base` registers the namespace over the composition `base` alone and logs an error naming the namespace and, for a schema failure, the failing path without the rejected value. A `base` that fails by itself rejects the registration under either value.
- `installSettingsSection` registers with `invalidStored: 'base'`. Its ten consumers already fell back to their entry when a stored section failed; they now do so with the namespace registered, so a write or a corrected document reaches them without a restart.
- The owner's `validate` receives a `SettingsValueOrigin`: `write` for `update`, `replace`, and `mutate`, and `stored` for a section read at registration or publish. An owner that throws for both keeps the previous behavior.
- The pi-ai adapter refuses only writes in `validate`. Its composition entry still resolves through `resolveProfiles`, so an unserviceable entry fails the plugin at load. Every later snapshot resolves through `resolveStoredProfiles`, route by route: a route that fails keeps the profile it last resolved to, or is absent from the route set when it has none, and the adapter logs an error naming the route and the reason.
- A stored route that failed stays in the configurable-provider directory, because its settings address is where it is corrected.
- `describe({ redactSecrets: true })` omits the `user` layer of a stored section incompatible with the schema instead of failing, and a write over a stored section that is not an object starts from an empty section. A namespace registered over its base would otherwise fail every redacted read, which the API proxy performs for `settings.describe` and before each wire write to any namespace, and could not be corrected by a write.
- `resolveProfile` refuses an `apiKeyEnv` that is not a reference name without quoting it, because the resolution message of a stored profile reaches the log. What a redacted `describe` returns for that field is decided in [the note on pasted credential references](2026-12-10-stored-entry-failures-and-pasted-credential-references.md).

## Alternatives considered

**Change `register` to fall back for every registrant.** Direct registrants rely on rejection to stop an owner from mounting over configuration it refuses, and three tests pin that. The half-registered state exists only in `installSettingsSection`, whose purpose is the fallback to the entry.

**Skip an override that names no catalog model, for writes too.** A write has a caller who can be told about a mistyped model id, and the package refuses every override that lands nowhere for that reason. Only a stored section lacks a caller.

**Remove stale `modelOverrides` entries from the stored document.** Rewriting a user's file at startup changes data the user did not ask to change, and a removed id can return in a later catalog.

**Register the failed route and answer its requests with the reason.** It makes the reason reachable without a log exporter, but a registered route with no models reaches every selector and model listing. That needs its own design for how selectors present such a route.

## Consequences

- One stored route that the section schema admits and that stops resolving no longer affects the other routes, at startup or after an external edit.
- The profile a failed route keeps is the one from the snapshot published before it, held in memory. A snapshot published without the route, including an empty document read while an editor rewrites the file in place, discards it, and the route is then not registered until its stored profile is corrected.
- A type error in one stored route fails the section schema before the adapter resolves any route. The settings seam sets only that route aside, as [the note on stored entry failures](2026-12-10-stored-entry-failures-and-pasted-credential-references.md) records. A type error outside every route still fails the whole section: the adapter runs on its composition entry, at startup, or keeps its last good value, after an external edit, until the section is corrected.
- A write to the namespace judges only the routes it adds or changes ([note](2026-12-17-settings-write-judges-only-changed-pi-ai-routes.md)), so a write that changes the failed route without correcting it is refused and a write that leaves it unchanged is accepted. The in-process rejection names the route; the API proxy replaces it with a value-free message, so a configuration surface does not show the reason.
- The reason for a failed stored route reaches the log, and, when the route is not registered, the `NO_ADAPTER` error of a request for it ([note](2026-12-11-no-adapter-names-why-a-stored-route-is-not-served.md)). The shipped profiles mount no log exporter.
- The pi-ai error line carries the resolution message, which quotes route keys, model ids, field names, and an unsupported `api` value. The settings seam's own line carries only the namespace and the schema path, so an owner `validate` failure at registration is reported without its cause.
- The [seam tests](../../../../packages/settings/settings/tests/settings.spec.ts) pin both `invalidStored` values, the origin passed to `validate`, redacted `describe`, writes over a non-object section, and the `installSettingsSection` repair path. An [API proxy test](../../../../packages/host/apiproxy/tests/api-proxy-config.spec.ts) pins `describe` and a correcting write through the API proxy handlers. The [adapter composition tests](../../../../packages/llm/llm-pi-ai/tests/loader-composition.spec.ts) pin startup with a failed stored route beside a valid one and an external edit that breaks a serving route.
