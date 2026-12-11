# Agent Note: A stored route's type error stays with its route, and a redacted settings read omits a credential typed into a reference field

Status: implemented

## Problem

Two gaps remained after [a stored pi-ai route that cannot be served stays with its route](2026-12-10-stored-pi-ai-route-failure-stays-with-its-route.md).

A credential typed into `apiKeyEnv`, where the name of a credential belongs, was returned by `describe({ redactSecrets: true })`. The field is a string with `role('credential-ref')`, which [the redactor](../../../../packages/settings/settings/src/redact.ts) treated as any other string, so the value reached the `value` and `user` layers of the descriptor the API proxy sends to configuration surfaces. The Models page reads each route's reference from that descriptor and sends the references back in a `credentials.describe` request. The pi-ai adapter already refused such a route without quoting the value, but `credentialRef` quoted the string it refused in its `TypeError`, and several callers pass that message to a log or an API response. The `apiKeyEnv` fields of `web-search-exa` and `web-search-perplexity` carried no role at all, and neither did their `apiKey` fields, which hold the key itself: a redacted read returned an inlined key in the `value` and `base` layers, and a stored one in `user`.

A stored route with a field of the wrong type, such as `defaultContextWindow: big`, failed the schema of the whole `llm-pi-ai` section. The route-by-route resolution of the adapter runs on a value the schema admitted, so it never saw that section: at startup the adapter ran on its composition entry, and every valid stored route was absent.

## Decision

- The redactor returns a `credential-ref` string only when it fits the reference-name grammar (`isCredentialRefName` from `@arx-ai/arx-credentials`); [a later change](2026-12-11-credential-form-in-a-reference-field.md) also omits a string inside the grammar with the form of a credential. Any other value is omitted from every data layer and from schema defaults. The serialized schema node keeps its type and role. A `credential-ref` role on a node that is not a string, inside a union, or on a dict key schema rejects the redacted read, as a secret in those positions does.
- `web-search-exa` and `web-search-perplexity` mark `apiKeyEnv` with `role('credential-ref')`.
- `web-search-exa` and `web-search-perplexity` mark `apiKey` with `role('secret')`. A redacted read omits its value from every layer and lists the slot under `secrets`. The provider reads the section in-process, where nothing is redacted, so key resolution is unchanged.
- `credentialRef` states the grammar in its `TypeError` and omits the rejected string.
- `SettingsRegisterOptions.independentEntries` names dicts whose entries the owner serves independently. When a stored section fails the schema inside one entry of such a dict, [the settings seam](../../../../packages/settings/settings/src/index.ts) replaces that entry in the merged candidate with the value it last resolved to and resolves again; when the entry has no such value, or the replacement fails too, it removes the entry. At registration the value an entry last resolved to is the one the composition `base` alone gives it. The value is copied before it is resolved again, because a published value is frozen and a dict resolver writes into the object it resolves. The seam logs an error naming the entry's path and the failing path. A failure outside every such entry, a `validate` failure, and every write keep the section-wide judgment. A declared path that does not lead to a dict through object fields of the schema rejects the registration.
- `installSettingsSection` passes `hooks.independentEntries` to the registration, and the pi-ai adapter declares `[['providers']]`.
- A redacted `describe` whose stored `user` layer cannot be projected whole describes it without the entries the last stored resolution set aside.
- The warning for a stored section that keeps its last good value names the failing schema path.

## Alternatives considered

**Mark `apiKeyEnv` as `role('secret')`.** The reference name is not a secret, and configuration surfaces need it: the Models page looks up credential state by that name and derives the name a typed key is stored under.

**Report the omitted value as a secret slot or a new descriptor field.** A secret slot tells a configuration surface that the field is write-only, which is false for a reference name. A new descriptor field has no consumer and would change the fields the API proxy sends.

**Recognize a credential inside the grammar by its appearance.** A reference name and a credential made of letters, digits, and underscores are both valid names, and a rule based on length, case, or a known prefix can refuse a name a deployment uses. [A later change](2026-12-11-credential-form-in-a-reference-field.md) measured such a rule and adopted it.

**Refuse the value in the schema with a string pattern.** A schemastery pattern failure quotes the rejected value in its message, and a schema failure is judged before the owner can name the route.

**Register a schema that admits any value per route and validate each route in the adapter.** The registered schema is also what configuration surfaces render and what redaction walks, and redaction refuses a schema node it cannot describe.

**Set aside the failing entry of every dict, without a declaration.** Leaving out one entry is safe only when the owner treats entries independently. In a dict of permission rules, leaving out a rule changes what the others allow.

**Resolve a failing entry from its remaining valid fields.** A route whose `baseURL` override applied without its other fields, or failed to apply while the others did, would send requests the stored profile did not describe. The entry is replaced or removed whole, including its `base` fields.

**Hand the set-aside entries to the owner.** The adapter could then list a set-aside route in the configurable-provider directory, as it does for a route that fails resolution. The owner would need a notification when the set of entries changes while the resolved value does not, and `settings/updated` fires only for a changed value. No current consumer justifies a second notification.

## Consequences

- A stored route that fails the section schema, for a field of the wrong type or any other schema rule, no longer affects the other stored routes, at startup or after an edit of the document. After an edit the route keeps the value it last resolved to; removing the route from the document removes it.
- At startup a set-aside route that the composition entry also declares runs on the composition profile alone, so no stored field of that route applies. The error line is the only report.
- The adapter does not receive a set-aside route. It writes no error of its own for it, and a hand-declared route that never resolved has no directory entry until its stored profile is corrected.
- A write to the namespace is still judged as one set and is refused while a stored route fails the schema.
- A credential that fits the reference-name grammar was indistinguishable from a name: stored as a reference, returned by a redacted read, and quoted by `MISSING_CREDENTIAL`. [A reference field now refuses a value with the form of a credential](2026-12-11-credential-form-in-a-reference-field.md).
- A configuration surface can no longer read an inlined or stored web-search `apiKey`; it sees only whether the slot is set. The Web settings page never read that field: it stores a typed key through the credentials seam under `apiKeyEnv`.
- `credentialRef` no longer names the string it refuses. A credentials file whose `refs` key is not a POSIX identifier is reported with the grammar and without the key.
- `@arx-ai/arx-settings` depends on `@arx-ai/arx-credentials` for the reference-name grammar.
- The [redaction tests](../../../../packages/settings/settings/tests/redact.spec.ts) pin the omission in every container, in every descriptor layer, and in schema defaults, and the rejected role placements. The [seam tests](../../../../packages/settings/settings/tests/settings.spec.ts) pin entry replacement and removal at registration and at publish, a kept entry that holds a dict and a dict inside a union, the section-wide cases, the declaration check, and the redacted `user` layer. The [adapter tests](../../../../packages/llm/llm-pi-ai/tests/dynamic-config.spec.ts) pin startup with wrong-typed stored routes and a stored credential in `apiKeyEnv`, the [composition test](../../../../packages/llm/llm-pi-ai/tests/loader-composition.spec.ts) pins an edit that types a serving route wrong, the [Exa](../../../../packages/web/web-search-exa/tests/settings.spec.ts) and [Perplexity](../../../../packages/web/web-search-perplexity/tests/settings.spec.ts) tests pin both fields of each provider, an [API proxy test](../../../../packages/host/apiproxy/tests/api-proxy-config.spec.ts) pins the descriptor the API proxy returns, and the keyless `stored-route-failure` snapshot runs once per defect against one expected transcript.
