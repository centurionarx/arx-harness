# Agent Note: Response bodies hold the caller's signal

Status: implemented

## Problem

An abort could leave a response body read running, with its connection open, when a garbage collection ran between the response headers and the abort. A `Request` built from a signal owns another `AbortController` that follows the given signal through a `WeakRef`. When nothing keeps that `Request` alive, the collection breaks the link and later aborts do nothing. `fetch` builds such a `Request` internally. Three shipped paths reached that state:

- **Exa and Perplexity search on Node 22.** Both send `redirect: 'error'` so that credentials never follow a redirect. In Node 22's undici (6.21.2 in Node 22.19.0, 6.29.2 in 22.24.0) the in-flight transfer keeps the internal `Request` alive for `redirect: 'follow'` and `'manual'`, but not for `'error'`. Node 24.24.0 (undici 7.30.4) and 26.0.0 (undici 8.0.2) keep it alive in every redirect mode.
- **E2B file reads on every supported Node version.** The E2B SDK builds a `Request`, passes that `Request`'s signal to `fetch`, and drops the `Request`, so the link that breaks lies outside `fetch`. Streamed reads (`readBytes`, `streamText`) drop it when they return the stream. Whole reads (`readText` and the reads behind an overwrite diff and a literal edit) hold it only in a local variable of a suspended async function.
- **The `/api` HTTP bridge on every supported Node version.** It also held the `Request` it dispatches only in a local variable, so a client that disconnected could leave the handler running.

A local variable is not a dependable reference. Interpreted code keeps it for the whole call; code that V8 has optimized drops it after its last use. A new process therefore passes a test that a process which has served about a thousand calls fails.

Each path was reproduced with a forced collection before the abort, against a local server that sends headers and a partial body. No search (6 of 6 per provider) and no streamed read (4 of 4 per method) settled, and the connection stayed open. On Node 24.24.0, whole reads hung after 600 earlier reads, and the bridge stopped 5 of 5 streamed responses after 300 earlier requests and 0 of 5 after 1000. Without the collection every abort worked.

## Decision

Keep the caller's signal connected through an object that lives as long as the transfer.

- `abortableResponse` in `@arx-ai/arx-web` pipes the body through a `TransformStream` with the caller's signal. The pipe registers its own listener on that signal, so an abort rejects the read with the signal's reason and cancels the transfer without depending on `fetch`. It is one function because both search providers need it for the same reason.
- `openRemote` in `@arx-ai/arx-fs-e2b` pipes the SDK's stream the same way, and every remote read goes through it. Whole reads drain that stream instead of requesting the SDK's `bytes` format. They pass the signal the SDK itself builds for a whole read, which adds its request timeout for the entire transfer, so a stalled read that nobody aborts still ends.
- The bridge records each `Request` in a `WeakMap` keyed by its `ServerResponse`, which the connection keeps alive. It repairs the link itself, so the handler and every listener on `request.signal` are covered.
- The provider and E2B tests replace the transport with one that never observes the signal. That is the state the collection leaves behind, and it fails without the fix on every Node version. A search test that forces a collection would pass unfixed on the Node 24 coverage job. The bridge test does force a collection, because its defect is the lost reference.

With the fix, each path stops in every trial on Node 22.19.0, 22.24.0, 24.24.0, and 26.0.0. The E2B reads and the bridge were also measured after 3000 earlier calls.

These callers were measured with a forced collection, in a new process and after 3000 earlier calls, and need no change:

- The `llm-pi-ai` adapter with the DeepSeek, OpenAI, Anthropic, Google, and Mistral routes. Their clients call `fetch` with a URL and the default redirect mode.
- `arx-github`, which also sends `redirect: 'error'`. It adds its own abort listener that cancels the body reader, so it does not depend on the link: a caller abort, its operation timeout, and its disposal each stopped 6 of 6 reads on all four Node versions.

## Alternatives considered

**Send `redirect: 'manual'` and refuse a 3xx status.** It works on Node 22 today only because of which objects undici's closures happen to reference, and it replaces the transport's refusal of redirects with a check in every provider.

**Race the body read against the signal.** The caller would settle, but the transfer would stay open until the server ended it.

**Wrap the global `fetch` or install a newer undici.** Either changes every request in the process to repair a few call sites.

**Pipe the bridge's response body with the abort signal.** It would stop the copy to the client, but the handler listens on `request.signal` and would keep running.

## Consequences

- A new credential-bearing web provider must wrap its response; [packages/web/AGENTS.md](../../../../packages/web/AGENTS.md) states the rule.
- The wrapped response has an empty `url`. No provider reads it.
- The E2B SDK's idle limit for streamed reads still depends on the broken link. A streamed read that stalls after a collection ends when its caller aborts, not at that limit.
- `abortableResponse` can be removed when Node 22 leaves the supported range. The E2B pipe and the bridge's `WeakMap` can be removed only when every supported Node version, or for E2B the SDK, keeps that link.
