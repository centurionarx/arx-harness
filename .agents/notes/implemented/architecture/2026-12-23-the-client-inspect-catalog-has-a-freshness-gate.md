# Agent Note: The client inspect catalog has a freshness gate

Status: implemented

## Problem

`cordis_inspect` describes client services, events, and types to the model from [api-catalog.ts](../../../../packages/extensions/cordis-client-runner/src/client/api-catalog.ts). That file is generated, but its generator was in no gate, and the file header named the commands of the host catalog, whose gate does not read this file. The generator had stopped working for two reasons:

- Four modules of `arx-client-runtime` named `ObservableSnapshot` through the package's own re-export. Typert requires an explicit package import where a type crosses a package.
- `arx-client-slots` declared `slots/changed` without `@param`. `arx-client-runtime` declared the same event a second time, so a repaired generator would have listed it twice.

Meanwhile the committed catalog told the model that `locale.register` requires a dictionary for every shipped locale and gave a signature that no longer exists. English is the only required locale.

## Decision

The four modules import the type from the package that declares it. `arx-client-slots` alone declares `slots/changed`, with its complete JSDoc. The generator rejects a listed service, method, or event that no declaration has, so a rename cannot remove it from the catalog unreported. It accepts `--check`, and `doc-sync` runs it as the `cordis-inspect-catalog` gate, beside the gate of the client slot catalog. The file header names the generator and the gate of this file.

## Alternatives considered

- **Let Typert follow a re-export inside the package.** The host face already obeys the explicit import, and the relaxation would affect every generated graph in order to keep four import lines.
- **Delete the generator and maintain the catalog by hand.** The catalog had already become false while a generator existed.

## Consequences

A JSDoc or signature change on an allowlisted client service or event now requires `pnpm run gen-cordis-inspect-catalog` in the same change. The gate takes about eight seconds. It compares the whole file, so it also reports a client type that the generator can no longer resolve.
