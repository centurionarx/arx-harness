# Agent Note: A settings write judges only the pi-ai routes it changes

Status: implemented

## Problem

The Models page could not remove a stored provider route set aside for a schema failure while another stored route passed the schema but could not be served. It was reproduced through the Loader with `settings-file` and `llm-pi-ai` over a document holding `openai: {}`, `groq` with `defaultMaxTokens: many`, and `mistral` with an empty `baseURL`.

- The settings seam sets `groq` aside and lists it in `setAside`; the page offers one write that removes it ([note](2026-12-11-set-aside-entries-reach-the-models-page.md)).
- `mistral` passes the schema, so it is stored, kept off the route set, and not listed. The `validate` that `llm-pi-ai` registers for its settings section resolved every route of a written section, so the write that removed `groq` was refused because of `mistral`, and so was an edit of `openai`.
- The write that removes `mistral` was refused by the seam because of `groq`. Only one write that removes both was accepted, and the page does not know that `mistral` is broken: the reason is in the configurable-provider directory (`unserviceableReason`) but not in the API proxy's provider listing.

A pi-ai catalog update that invalidates a stored route caused the same block for every write of the page.

## Decision

- `assertServiceable(candidate, previous)` in [the adapter configuration](../../../../packages/llm/llm-pi-ai/src/config.ts) resolves only the routes of the written section whose profile is absent from `previous` or differs from it by `deepEqualJson`. The adapter's `validate` passes the section serving before the write, which the settings source still returns while the write is validated.
- A route the write leaves unchanged is resolved after the commit like any stored route: it keeps its last serviceable profile or is not registered, and the adapter logs the reason again for the new section. A write that changes such a route without correcting it is refused naming the route and the field.
- The settings seam is unchanged. A write is still refused while a stored route fails the section schema, so the set-aside notice keeps its single removal of every listed path.
- The Models page's message for a refused removal names only an unwritable document, because an unserviceable route no longer causes that refusal.

## Alternatives considered

**Keep the whole-section check and document the file edit.** The page then cannot remove a set-aside route, or save any other change, while one stored route is unserviceable, and it does not say which route; a catalog update produces that state without any edit.

**Accept a write in the settings seam that does not touch a set-aside entry.** Without the change here, the removal of `groq` is still refused because of `mistral`. It also changes what an accepted write means for every caller of the seam, which [the earlier note](2026-12-11-set-aside-entries-reach-the-models-page.md) rejected.

**List unserviceable routes on the page and remove them with the set-aside entries.** The reason would have to cross the API proxy, whose mapping is frozen for the GL4-04 calibration, and a removal deletes configuration that often needs one field corrected. Every other write would stay blocked.

**Give the settings seam a per-entry check.** A `validate` that receives the changed entries, or a separate per-entry hook, reaches the same result through a new seam API that only `llm-pi-ai` would use; it fits when a second namespace declares independent entries.

## Consequences

- A write that leaves a stored unserviceable route unchanged is accepted, including the removal of set-aside routes and an edit of another route. An accepted write no longer means that every route of the section serves; the reason for a route that does not serve stays in the log and in the directory entry, which the Models page does not show.
- A route counts as changed when it differs from the section serving before the write, not from the stored document. After an edit outside the page, a set-aside route or a section kept on its last good value serves a profile older than the document. A write that leaves such a route as stored then counts it as changed and checks it, and a write that sets a route back to the unserviceable profile the section still holds is accepted without a check. The routes served after that write are the same as before it.
- Routes from the composition entry are equal on both sides and are not resolved again by a write; the entry was resolved at load.
- The [config tests](../../../../packages/llm/llm-pi-ai/tests/config.spec.ts) cover a changed, an unchanged, and a new route. The [adapter tests](../../../../packages/llm/llm-pi-ai/tests/dynamic-config.spec.ts) cover an accepted write beside two failed routes and a refused write that changes one of them. The [Loader composition test](../../../../packages/llm/llm-pi-ai/tests/loader-composition.spec.ts) boots the reproduction document. The [browser scenario](../../../../apps/web/tests/models-settings-set-aside.e2e.ts) removes the set-aside entries from the page while an unserviceable route stays in the document.
