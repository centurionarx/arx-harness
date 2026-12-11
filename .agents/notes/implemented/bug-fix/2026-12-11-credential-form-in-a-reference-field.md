# Agent Note: A reference field refuses a value with the form of a credential

Status: implemented

## Problem

After [a redacted settings read omits a credential typed into a reference field](2026-12-10-stored-entry-failures-and-pasted-credential-references.md), a credential was recognized only when it fell outside the reference-name grammar. Several common key formats use only letters, digits, and underscores, so they fit the grammar. Such a value in a pi-ai route's `apiKeyEnv` was stored as a reference name, returned by `describe({ redactSecrets: true })`, used by the Web settings page as the placeholder of its key input, and quoted by the `MISSING_CREDENTIAL` failure of every request to the route, which reaches the log and the session.

The Models and Web settings pages have no input for a reference name: they derive `<ROUTE>_API_KEY`. The value arrives through an edit of `settings.yaml`, a composition entry, or a settings write by another client.

## Decision

- `@arx-ai/arx-credentials` exports [`hasCredentialForm`](../../../../packages/credentials/credentials/src/index.ts). A string matches when a run of letters and digits between underscores contains a digit and is 32 characters or longer, or 20 characters or longer with both letter cases, or when the whole string is 32 characters or longer with a digit and both letter cases.
- `credentialRef` and `isCredentialRefName` keep the grammar alone, so a reference already stored under a matching name stays addressable.
- [The redactor](../../../../packages/settings/settings/src/redact.ts) omits a `credential-ref` string that matches, as it omits one outside the grammar.
- [The pi-ai profile resolution](../../../../packages/llm/llm-pi-ai/src/config.ts) refuses an `apiKeyEnv` that matches, without quoting it. The refusal applies to a composition entry, a settings write, and a stored route, as the grammar refusal does.
- [The search-provider key source](../../../../packages/web/web/src/provider-key.ts) does not look a matching reference up in the credential store, so its store-failure warning cannot quote one.
- `credentials-local` reports a stored name outside the grammar with the section, the record, and the file, and without the name.
- The settings seam reports a stored section that its owner's `validate` refused as refused by the owner's validation, without the owner's message. `resolveStored` wraps that failure in a private `StoredSectionRefusal`; a registration that rejects still throws the owner's own error.
- The `independentEntries` documentation states that a kept value is copied with `structuredClone` and resolved again, so the entry schema must resolve its own output to itself and produce data that can be copied.

## Alternatives considered

**Keep the grammar as the only test.** The previous note chose this because a rule based on length or letter case can refuse a name a deployment uses. Measured against 554 environment-variable names (the launch environment of a development container, every name ending in `_KEY`, `_TOKEN`, `_SECRET`, or `_PASSWORD` in this repository, and the names the installed pi-ai reads), the chosen rule refuses none, and it matches every sampled token of the prefixed, hexadecimal, and unprefixed 32-character formats that fit the grammar. The owner accepted the remaining risk of refusing an unusual name in exchange for closing the disclosure.

**Require upper-case names.** It matches every lower-case and mixed-case token and needs no length. Lower-case and mixed-case environment names are legal and in use, so the rule would refuse working configurations.

**A list of vendor prefixes.** A list needs an entry per vendor and a length threshold per entry, and unprefixed formats would still pass. The run-length rule covers the prefixed formats without naming a vendor.

**Refuse the value in `credentialRef`.** Every consumer would be covered by one check. `credentials-local` brands stored reference names with it at load, so a stored reference whose name matches would make the credentials file unreadable.

**Refuse only settings writes.** A stored route would keep resolving through the value, and each request to it would quote the value in `MISSING_CREDENTIAL`.

**Split `resolveStored` so that callers run the owner's `validate`.** The two callers would each repeat the order of schema resolution, validation, and entry reports. A private wrapper error keeps that order in one place.

## Consequences

- A pi-ai route whose `apiKeyEnv` matches is refused: a composition entry fails at load, a settings write is rejected, and a stored route keeps the profile it last resolved to or is not registered. The refusal names the route and the field.
- A reference name that matches is refused in the same way and omitted from redacted reads. The rule requires a digit inside a run of 20 or more letters and digits, which names made of words separated by underscores do not have. A name derived by the Models page matches only for a route id holding a run of 32 or more letters and digits with a digit.
- The rule has known misses. A token shorter than 32 characters with no digit, about 1.5% of random 24-character tokens, and an identifier in one letter case shorter than 32 characters read as names.
- `web-search-exa` and `web-search-perplexity` do not refuse a matching `apiKeyEnv`. The redacted read omits it, the store is not asked about it, and the launch-environment lookup under that name finds nothing.
- A stored route that the settings seam set aside is absent from the redacted `user` layer when that layer cannot be projected whole. The Models page offers removal only for a route present in that layer, so such a route is corrected in `settings.yaml`.
- The [credential tests](../../../../packages/credentials/credentials/tests/credentials.spec.ts) pin the rule on token formats and on names. The [redaction tests](../../../../packages/settings/settings/tests/redact.spec.ts), the [pi-ai settings tests](../../../../packages/llm/llm-pi-ai/tests/dynamic-config.spec.ts), and the `stored-route-failure` headless snapshot cover a matching value in a stored route.
