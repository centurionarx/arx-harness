# Agent Note: Stored entries set aside reach the Models page

Status: implemented

## Problem

A provider route stored in `settings.yaml` with a field of the wrong type could be corrected only by editing the file. The [settings seam](../../../../packages/settings/settings/src/index.ts) sets such a route aside ([independent entries](2026-12-10-stored-pi-ai-route-failure-stays-with-its-route.md)), and three facts kept the Models page from acting on it. They were reproduced through the Loader with `settings-file` and `llm-pi-ai`.

- A route that is invalid when the Host starts is in no layer of the redacted descriptor: `value` resolves without it, and `user` is described without it because the layer cannot be projected with it. A hand-declared route then has no entry in the configurable-provider directory and no row on the page. A catalog route has a row that reads as unconfigured, and the page offers removal only for a route present in `user`.
- A route that becomes invalid while the Host runs keeps its last resolved profile in `value` and is absent from `user`. It has a row, without the removal action.
- A write resolves the stored section whole. While the document holds one such route, every write to the namespace is refused: an edit of another provider, a new route, and, when two routes are set aside, the removal of one of them. Over the API proxy the refusal is one fixed sentence that names no route, because a schema message can quote a stored value.

Separately, the Models page accepted a hand-declared route id whose derived credential reference has the form of a credential ([note](2026-12-11-credential-form-in-a-reference-field.md)). The adapter refuses that profile, and the page showed the same fixed sentence.

## Decision

- `SettingsDescriptor` carries `setAside`: the paths, from the section root, of the independent entries the last stored resolution set aside. The field is present on redacted and verbatim reads and omitted when there is no such entry. A path holds dict keys of the stored document and never a value; the seam already writes the same paths to the log.
- The API proxy passes the list through as `SettingsNamespaceView.setAside`, on `settings.describe` and on every write answer. The mapping lives in `packages/host/apiproxy/src/api-proxy.ts`, a file frozen for the GL4-04 calibration; the owner released it for this one field.
- The Models page reads `setAside` for the namespaces the provider directory addresses and renders a notice above the provider rows. The notice names each entry by its document path (`llm-pi-ai.providers.acme`), states that changes to other providers in the same section are refused while the entries stay, and offers one removal behind a confirmation dialog that lists the same entries the confirmed write removes. The page mounts the notice only while an entry is listed, so an open dialog ends with the entries. While the notice stays mounted, a change of the listed entries clears the dialog's failure text, which answered the earlier list; a refusal that follows a partial removal across two namespaces arrives after that change and stays shown. The dialog's list scrolls within a bounded height, so its actions stay on screen for a long list. When a confirmed removal unmounts the notice, focus moves to the section heading through the `returnFocus` option of the `Modal` primitive; the provider delete dialog uses the same option. The action is disabled under a read-only settings provider.
- The removal is one `settings.mutate` per namespace that unsets every listed path of that namespace, since a write that leaves one of them is refused. It carries the `revision` the paths were read at: an entry corrected in the document since then is kept, and the write answers `settings-conflict`, which the dialog states in the page language. Each answer is folded into the shared settings view, so the notice follows the write without waiting for the pushed invalidation.
- The card that declares a route limits each part of the id between dashes to 31 characters. `deriveKeyRef` turns each part into one upper-case run of the reference, and `hasCredentialForm` matches an upper-case run only when it has 32 characters or more and holds a digit.

## Alternatives considered

**Offer the row removal for a route present in `value` and absent from `base`.** This was the first proposal. It covers only the route that became invalid while the Host runs, and only until the next start; the route that is invalid at start is in neither layer. A namespace whose schema defaults populate the path would also get a removal action that removes nothing.

**Accept a write that does not touch the entries already set aside.** Edits of other providers would then succeed beside an invalid route. A write would persist a section that does not resolve whole, which changes what a successful write means for every caller of the seam, and a row edit of a set-aside catalog route would still be refused. The notice makes the cause visible and removable with one action, which is enough for the page; revisit if a second configuration surface needs writes to succeed beside a set-aside entry.

**Describe a set-aside entry in the redacted `user` layer with a placeholder.** No value is neutral for every entry schema, and presence in `user` is what marks a field as overridden, so a placeholder would be read as stored data.

**Remove one entry at a time.** With two entries set aside the seam refuses the removal of either, so a per-entry action would fail exactly when the document is most damaged.

**Call `hasCredentialForm` from the card.** The browser half of a client package does not import a Host package. The limit is a sufficient condition, and a [test](../../../../packages/client/ui-settings-models/tests/provider-form.client.spec.tsx) checks it against the rule: the longest id the card admits derives a reference without the form, and one more character in a part with a digit derives one with it.

**Name the route in the proxy's refusal.** The proxy folds every seam refusal into one sentence because schema and owner messages can quote credentials. Selecting the safe part of a message is a separate decision about that wire rule.

## Consequences

- A set-aside route can be removed from the Models page, whether it was invalid at start or became invalid while the Host runs, unless another stored route of the section blocks the write (next item). Removing a route that still runs on its last resolved profile stops serving it, and the confirmation dialog says so.
- The removal is refused while another stored route fails the check `llm-pi-ai` runs on a write, such as an empty `baseURL` or an `apiKeyEnv` with the form of a credential. Such a route passes the schema, so it is not set aside and not listed; its row removal is refused in turn because of the set-aside entry, and only a write that removes both would be accepted. The wire refusal names no cause, so the dialog states the two known ones (another entry that fails a check, or a document that cannot be written) and the user corrects that route in `settings.yaml`. Naming such routes, or removing them in the same write, is left for a later change.
- The removal deletes every listed entry of the namespace. A user who wants to keep one corrects it in `settings.yaml`.
- No credential is removed with an entry: the reference it names is not readable from the descriptor. A key stored under the derived reference stays in the credential store and is found again by a route created under the same id.
- A stored section that fails outside every independent entry, or that the owner's `validate` refuses, sets no entry aside. The namespace then runs without its stored section when the failure is found at start, or on its last valid value when the document changed while the Host runs; `setAside` is absent, and the page shows nothing for it; that case is still corrected in the file.
- Only the Models page reads the list. `llm-pi-ai` is the one namespace that declares independent entries today.
- The id limit also refuses a part of 32 or more letters with no digit, whose derived reference the adapter would accept. A route already stored under a longer id is unaffected: the limit applies where an id is chosen.
- The [seam tests](../../../../packages/settings/settings/tests/settings.spec.ts) cover the list on both reads and after a write. The [proxy test](../../../../packages/host/apiproxy/tests/api-proxy-config.spec.ts) covers the wire field, the refusal of a partial removal without the stored value, and the removal. The [Loader composition test](../../../../packages/llm/llm-pi-ai/tests/loader-composition.spec.ts) boots `llm-pi-ai` over a document with two invalid routes. The [component tests](../../../../packages/client/ui-settings-models/tests/components.client.spec.tsx) cover the notice, the entries listed in the dialog, the confirmed removal, each kind of failure, a dialog whose entries leave the document, a pending removal, and a read-only provider. The [browser scenario](../../../../apps/web/tests/models-settings-set-aside.e2e.ts) drives the assembled page over such a document without a model call.
