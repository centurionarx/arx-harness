# Agent Note: A reference field refuses a value with the form of a credential

Status: implemented

## Problem

After [a redacted settings read omits a credential typed into a reference field](2026-12-10-stored-entry-failures-and-pasted-credential-references.md), a credential was recognized only when it fell outside the reference-name grammar. Several common key formats use only letters, digits, and underscores, so they fit the grammar. Such a value in a pi-ai route's `apiKeyEnv` was stored as a reference name, returned by `describe({ redactSecrets: true })`, and quoted by the `MISSING_CREDENTIAL` failure of every request to the route, which reaches the log and the session.

The Models and Web settings pages have no input for a reference name: they derive `<ROUTE>_API_KEY`. The value arrives through an edit of `settings.yaml`, a composition entry, or a settings write by another client.

## Decision

- `@arx-ai/arx-credentials` exports [`hasCredentialForm`](../../../../packages/credentials/credentials/src/index.ts). With a run meaning the letters and digits between two underscores, a string matches when a run of 32 characters or more holds a digit or both letter cases, when a run of 20 characters or more holds a digit and both letter cases, or when the whole string is 32 characters or more and holds a digit and both letter cases.
- `credentialRef` and `isCredentialRefName` keep the grammar alone, so a reference already stored under a matching name stays addressable. `isUsableCredentialRefName` pairs the grammar with `hasCredentialForm`, and the redactor, the pi-ai profile resolution, and the search-provider key source ask it.
- [The redactor](../../../../packages/settings/settings/src/redact.ts) omits a `credential-ref` string that matches, as it omits one outside the grammar.
- [The pi-ai profile resolution](../../../../packages/llm/llm-pi-ai/src/config.ts) refuses an `apiKeyEnv` that matches, without quoting it. The refusal applies to a composition entry, a settings write, and a stored route, as the grammar refusal does.
- [The search-provider key source](../../../../packages/web/web/src/provider-key.ts) does not use a matching reference: it looks it up neither in the credential store nor in the launch environment, and logs a warning that omits it once for each such reference, again only after the configured reference has changed. A provider plugin refreshes the source when it binds it and again when its settings section attaches, so a warning for each refresh repeated the same line at startup. Its store-failure warning quotes the reference the store was asked about, so that warning cannot quote one. The cached store value belongs to one reference and one read: a refresh under another reference drops it before reading, and only the latest read writes it, so a failed read or reads that settle out of order cannot leave the key of an earlier reference or an earlier answer in use.
- `credentials-local` reports a stored name outside the grammar with the section, the record, and the file, and without the name. Its other messages, at load and from `set` and `unset`, describe a reference or environment name with the form of a credential instead of quoting it. An unknown top-level key is quoted only when it is a usable reference name, because a credential can be typed at the wrong indentation, and the message lists the three keys the document accepts. The seam's listener-failure warning describes a subject with the form of a credential instead of quoting it.
- The settings seam reports a stored section that its owner's `validate` refused as refused by the owner's validation, without the owner's message. `resolveStored` wraps that failure in a private `StoredSectionRefusal`; a registration that rejects still throws the owner's own error.
- The `independentEntries` documentation states that a kept value is copied with `structuredClone` and resolved again, so the entry schema must resolve its own output to itself and produce data that can be copied.

## Alternatives considered

**Keep the grammar as the only test.** The previous note chose this because a rule based on length or letter case can refuse a name a deployment uses. Measured against 3,766 names (the launch environment of a development container, every upper-case identifier with underscores and every name ending in a key, token, secret, or password suffix in this repository, and the names the installed pi-ai reads), the chosen rule refuses one: `NoDefaultCurrentDirectoryInExePath`, a Windows shell setting that no deployment stores a credential under. Of 100,000 random samples per format, it misses none of the prefixed formats with a run of 32 characters or more, of the hexadecimal formats, and of the unprefixed 32-character format that fit the grammar.

**Require a digit in every rule.** No name in the measured set is refused. A token of letters only, such as the `hf_` prefix followed by 34 letters, then reads as a name whatever its length, and `MISSING_CREDENTIAL` quotes it. The 32-character rule therefore also matches a run with both letter cases and no digit, at the cost of the one name above and of any camel-case name of 32 letters or more with no underscore.

**Drop the digit requirement from the 20-character rule as well.** It would match a token of 20 to 31 letters, and also a camel-case name of that length, such as `azureOpenAiApiKeyProduction`.

**Require upper-case names.** It matches every lower-case and mixed-case token and needs no length. Lower-case and mixed-case environment names are legal and in use, so the rule would refuse working configurations.

**A list of vendor prefixes.** A list needs an entry per vendor and a length threshold per entry, and unprefixed formats would still pass. The run-length rule covers the prefixed formats without naming a vendor.

**Refuse the value in `credentialRef`.** Every consumer would be covered by one check. `credentials-local` brands stored reference names with it at load, so a stored reference whose name matches would make the credentials file unreadable.

**Refuse only settings writes.** A stored route would keep resolving through the value, and each request to it would quote the value in `MISSING_CREDENTIAL`.

**Split `resolveStored` so that callers run the owner's `validate`.** The two callers would each repeat the order of schema resolution, validation, and entry reports. A private wrapper error keeps that order in one place.

## Consequences

- A pi-ai route whose `apiKeyEnv` matches is refused: a composition entry fails at load, a settings write is rejected, and a stored route keeps the profile it last resolved to or is not registered. The refusal names the route and the field.
- A reference name that meets a rule is refused in the same way and omitted from redacted reads: for example a camel-case name of 32 letters or more with no underscore, or a name of 32 characters or more with a digit and both letter cases, underscores included. A name in one letter case with underscores between words shorter than 32 characters never matches. A renamed reference needs its credential stored again under the new name. A name derived by the Models page is upper-case, so it matches only for a route id with a part between hyphens that holds 32 or more letters and digits with a digit; the page does not refuse such an id, and the route then cannot store a key until each part of its id between hyphens is shorter than 32 characters or holds no digit.
- The rule has known misses, which read as names: a run of letters in one case, of any length; a run shorter than 32 characters that holds no digit or one letter case; and a run shorter than 20 characters that holds a digit and both letter cases, inside a string shorter than 32 characters. A random token of 24 letters and digits falls in the second group about 1.5% of the time, and one of 20 about 3%.
- `web-search-exa` and `web-search-perplexity` do not refuse a matching `apiKeyEnv`. The redacted read omits it, the key source does not use it and logs a warning that omits it, and the Web settings page shows no key input for the provider.
- `webhook-github` reads its `secretEnv` reference from its composition entry alone and never logs or describes it, so it applies the grammar alone.
- A stored route that the settings seam set aside is absent from the redacted `user` layer when that layer cannot be projected whole. The Models page offers removal only for a route present in that layer, so such a route is corrected in `settings.yaml`.
- The [credential tests](../../../../packages/credentials/credentials/tests/credentials.spec.ts) pin the rule on token formats and on names. The [redaction tests](../../../../packages/settings/settings/tests/redact.spec.ts) and the [pi-ai settings tests](../../../../packages/llm/llm-pi-ai/tests/dynamic-config.spec.ts) cover a matching value in a stored route. The [Loader composition tests](../../../../packages/llm/llm-pi-ai/tests/loader-composition.spec.ts) boot the adapter, the settings file, and the credentials file through the Loader and pin, for a format with digits and one of letters only, that a stored route is left out, that a composition entry fails at load, and that neither the log, the error, nor the redacted read holds the value. The `stored-route-credential` headless snapshot sends the prompt to the route that holds the value and pins a transcript that answers `NO_ADAPTER` and never holds the value; the `stored-route-failure` snapshot pins that another stored route still answers.
