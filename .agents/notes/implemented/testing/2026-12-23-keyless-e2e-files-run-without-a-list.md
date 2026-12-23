# Agent Note: Keyless e2e files run in CI without a file list

Status: implemented

## Problem

CI ran e2e files from a hand-written list in the `built-bin-smoke` gate. The only job that runs all of them, [real-API e2e](2026-06-19-real-api-e2e-ci.md), is skipped unless the deployment declares a provider key. About twenty files hold cases that need no key and were in no pull-request gate, and three of them had stopped passing unnoticed:

- [load-path.e2e.ts](../../../../packages/examples/acp-demo/tests/load-path.e2e.ts) named `@arx-ai/arx-llm-deepseek`, a package that no longer exists.
- [keyless-smoke.e2e.ts](../../../../examples/jsonrpc-agent/tests/keyless-smoke.e2e.ts) reported a product defect: `examples/jsonrpc-agent/cordis.yml` declared the `deepseek-official` route without models, so the documented composition did not start. The snapshot suite did not see it because its overlay disables that row.
- [web-agent-presets.e2e.ts](../../../../apps/cli/tests/web-agent-presets.e2e.ts) booted the Web composition with a host row whose services it disables, and expected a tool catalog without `present` and `project`.

The Graphify integration tests under `.arx/integrations/graphify/` were in no gate either.

## Decision

The Linux `ci-consumers` lane runs `pnpm run test:e2e` as the `keyless-e2e` gate, against the built tree and with every provider key set to an empty value. A file that needs a key or an absent host capability already skips itself, so a new file is required in CI as soon as it exists. The empty values also keep a developer's `.env` from turning a local run of the lane into paid requests. The gate keeps the schedule position of the smoke that it replaces.

The other lanes, including native Windows and macOS, keep the `built-bin-smoke` list. Most of the files were never run there, and that qualification is separate work.

The Linux static lane runs the Graphify tests through `pnpm run test:graphify`. The cases that need the Graphify Python environment skip themselves where it is absent.

The JSON-RPC example declares the two models that the headless example declares. Its endpoint stays a literal, as [configuration source ownership](../architecture/2026-08-04-configuration-source-ownership.md) requires; the smoke starts a copy that differs in that one line, and the README no longer states that the example reads `DEEPSEEK_BASE_URL`.

## Alternatives considered

**Add the three files to the list.** Rejected because the list is the cause: the next file would be missed the same way.

**A gate that compares the list with the files on disk.** Rejected because it adds a second registration and an exception list for files that need a key, while the files already decide that themselves.

## Consequences

The complete keyless run took 25 seconds on a four-core container, where the listed files alone account for most of that time. An e2e file that fails without a key now blocks a pull request.
