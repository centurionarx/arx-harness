# Agent Note: NO_ADAPTER names why a stored route is not served

Status: implemented

## Problem

A stored `llm-pi-ai` route that fails resolution, such as one whose `apiKeyEnv` holds a credential instead of a reference name, is not registered when it has no earlier serviceable profile. The adapter wrote the reason to the log only ([note](2026-12-10-stored-pi-ai-route-failure-stays-with-its-route.md)). The headless composition mounts no log exporter, so a prompt sent to that route ended with `NO_ADAPTER: no adapter registered for provider "deepseek-official"` and nothing that named the field to correct. The `stored-route-credential` headless snapshot reproduced it.

## Decision

- `LlmConfigurableProvider` carries an optional `unserviceableReason`: the owning adapter's statement of why the configuration at the entry's settings address cannot be served. The adapter never quotes a field meant to hold a credential or a credential reference; other fields may be quoted as typed. It is present only while that configuration fails. The registry refuses an empty reason with `INVALID_DIRECTORY`, as it refuses the other empty entry fields.
- When a request finds no adapter for a route, `LlmRuntime` looks the route up in the configurable-provider directory. An entry with a reason makes the error `no adapter registered for provider "<route>": the adapter refused its "<settingsNs>" settings: <reason>`; a route with no entry or no reason keeps the previous message.
- The code stays `NO_ADAPTER`. The agent loop tolerates `NO_ADAPTER` from `prepareCall` so that middleware can serve an unregistered route, and the dispatch then fails with the same code; a new code would end that path for a route that middleware serves.
- `llm-pi-ai` puts the reason from `resolveStoredProfiles` on the route's directory entry. That message names the route and the field and never holds the `apiKeyEnv` value, because `resolveProfile` refuses a credential in `apiKeyEnv` without quoting it.

## Alternatives considered

**A separate registry method for unserviceable routes.** The directory already lists a failed stored route so that its settings address can be corrected, and it is replaced as one set whenever the adapter's resolution changes. A second registration would duplicate that lifecycle and its replace and disposal rules.

**Register the failed route and answer its requests with the reason.** The earlier note rejected this: a registered route with no models reaches every selector and model listing.

**A new error code for a route whose configuration fails.** It would let callers route on the cause, but no caller does today, and it would change the agent loop's handling described above.

## Consequences

- A headless or ACP run that sends a prompt to such a route ends with the reason in the `turn/end` error, and the session log holds it. A model selection of the route over the API proxy answers `model-unavailable` with the same message. The `stored-route-credential` snapshot pins the message for both credential formats and that it never holds the value.
- A route that keeps its last serviceable profile still serves, so its requests carry no reason; the log line remains the only report for it.
- The reason is the resolver's message, which quotes typed values of other fields: route keys, model ids, `modelOverrides` keys, `compat` field names, `reasoningEfforts` level keys, and an unsupported route or model `api`. Before this change it reached only the log; it now also reaches the session log and every client of the error. `apiKeyEnv` and `headers`, the fields meant to hold a credential or its reference, are never quoted; a credential typed into one of the quoted fields would be quoted with it, as it already was in the log.
- When the llm registry refuses a directory update, for a route another adapter family already declares, the previous entries stay and their reasons can be stale or missing until an update is accepted. The refusal is logged.
- The API proxy's provider listing does not forward `unserviceableReason`, so the Models page does not show it. That listing lives in `packages/host/apiproxy/src/api-proxy.ts`, a file frozen for the GL4-04 calibration.
- A route that the settings seam set aside for a schema failure never reaches the adapter, so its directory entry carries no reason; the seam's `setAside` list and log line report it ([note](2026-12-11-set-aside-entries-reach-the-models-page.md)).
- The [topology tests](../../../../packages/llm/llm/tests/topology.spec.ts) cover the message with and without a reason, its withdrawal on `replace`, and the refusal of an empty reason. The [pi-ai settings tests](../../../../packages/llm/llm-pi-ai/tests/dynamic-config.spec.ts) cover the reason on the directory entry, in a request's error, and its withdrawal after a correcting write.
