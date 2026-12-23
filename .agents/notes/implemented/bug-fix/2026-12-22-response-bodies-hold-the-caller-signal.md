# Agent Note: Response bodies hold the caller's signal

Status: implemented

## Problem

An abort could leave a response body read running, with its connection open, when a garbage collection ran between the response headers and the abort. A `Request` built from a signal owns another `AbortController` that follows the given signal through a `WeakRef`. When nothing keeps that `Request` alive, the collection breaks the link and later aborts do nothing. `fetch` builds such a `Request` internally. Three shipped paths reached that state:

- **Exa and Perplexity search on Node 22.** Both send `redirect: 'error'` so that credentials never follow a redirect. In Node 22's undici (6.21.2 in Node 22.19.0, 6.29.2 in 22.24.0) the in-flight transfer keeps the internal `Request` alive for `redirect: 'follow'` and `'manual'`, but not for `'error'`. Node 24.24.0 (undici 7.30.4) and 26.0.0 (undici 8.0.2) keep it alive in every redirect mode.
- **E2B requests on every supported Node version.** For `files.read`, `files.write`, `Sandbox.create`, and `sandbox.kill` the E2B SDK builds a `Request`, passes that `Request`'s signal to `fetch`, and drops the `Request`, so the link that breaks lies outside `fetch`. The SDK's request timeout travels on the same signal and is lost with it. Streamed reads (`readBytes`, `streamText`) drop the `Request` when they return the stream. Whole reads, uploads, and error responses hold it only in a local variable of a suspended async function. Creation and deletion send a clone that nothing holds, so they lose their timeout in a new process and even before the response headers.
- **The `/api` HTTP bridge on every supported Node version.** It also held the `Request` it dispatches only in a local variable, so a client that disconnected could leave the handler running.

A local variable is not a dependable reference. Interpreted code keeps it for the whole call; code that V8 has optimized drops it after its last use. A new process therefore passes a test that a process which has served about a thousand calls fails.

Each path was reproduced with a forced collection before the abort, against a local server that sends headers and a partial body. No search (6 of 6 per provider) and no streamed read (4 of 4 per method) settled, and the connection stayed open. On Node 24.24.0, whole reads hung after 600 earlier reads and uploads after 2500 (4 of 4), and the bridge stopped 5 of 5 streamed responses after 300 earlier requests and 0 of 5 after 1000. Without the collection every abort worked.

## Decision

Keep the caller's signal connected through an object that lives as long as the transfer.

- `abortableResponse` in `@arx-ai/arx-web` pipes the body through a `TransformStream` with the caller's signal. The pipe registers its own listener on that signal, so an abort rejects the read with the signal's reason and cancels the transfer without depending on `fetch`. It is one function because both search providers need it for the same reason.
- `openReadStream` in `@arx-ai/arx-fs-e2b` pipes the SDK's stream the same way.
- `settleE2BRequest` in `@arx-ai/arx-e2b` wraps every `files.read` and `files.write` call of the filesystem and subprocess adapters, and the creation and deletion of the sandbox. The SDK gives no access to the body of a whole read, an upload, or an error response, so this function rejects when the caller aborts or the SDK's request timeout elapses, whichever is first. A stream that opens after its read was given up is cancelled, and a sandbox created after its creation was given up is deleted. The SDK's RPC calls (metadata, directories, and commands) pass a URL and the signal directly to `fetch` with `redirect: 'follow'`, which keeps the link.
- The bridge records each `Request` in a `WeakMap` keyed by its `ServerResponse`, which the connection keeps alive. It repairs the link itself, so the handler and every listener on `request.signal` are covered.
- The provider and E2B tests replace the transport with one that never observes the signal. That is the state the collection leaves behind, and it fails without the fix on every Node version. A search test that forces a collection would pass unfixed on the Node 24 coverage job. The bridge test does force a collection, because its defect is the lost reference.

With the fix, each path stops in every trial on Node 22.19.0, 22.24.0, 24.24.0, and 26.0.0. The E2B file transfers, including stalled error responses and the request timeout, and the bridge were also measured after 3000 earlier calls.

These callers were measured with a forced collection, in a new process and after 3000 earlier calls, and need no change:

- The `llm-pi-ai` adapter with the DeepSeek, OpenAI, Anthropic, Google, and Mistral routes. Their clients call `fetch` with a URL and the default redirect mode.
- `arx-github`, which also sends `redirect: 'error'`. It adds its own abort listener that cancels the body reader, so it does not depend on the link: a caller abort, its operation timeout, and its disposal each stopped 6 of 6 reads on all four Node versions.

## Alternatives considered

**Send `redirect: 'manual'` and refuse a 3xx status.** It works on Node 22 today only because of which objects undici's closures happen to reference, and it replaces the transport's refusal of redirects with a check in every provider.

**Only race every body read against the signal.** The caller would settle, but the transfer would stay open until the server ended it. This is used only where the SDK hides the body.

**Drain the SDK's stream for E2B whole reads.** An abort would also close the connection, but the stream format skips the SDK's health check, so the error for a sandbox that ended during the read would no longer say so. It would not cover uploads or error responses.

**Wrap the global `fetch` or install a newer undici.** Either changes every request in the process to repair a few call sites.

**Pipe the bridge's response body with the abort signal.** It would stop the copy to the client, but the handler listens on `request.signal` and would keep running.

## Consequences

- A new credential-bearing web provider must wrap its response; [packages/web/AGENTS.md](../../../../packages/web/AGENTS.md) states the rule.
- The wrapped response has an empty `url`. No provider reads it.
- When the link is already broken, an E2B whole read, upload, error response, creation, or deletion that was given up keeps its connection until the server ends it or the HTTP client's idle limit elapses. The caller and the per-file mutation lock are released at once.
- The E2B SDK's idle limit for streamed reads still depends on the broken link. A streamed read that stalls after a collection ends when its caller aborts, not at that limit.
- `abortableResponse` can be removed when Node 22 leaves the supported range. `settleE2BRequest`, the E2B pipe, and the bridge's `WeakMap` can be removed only when every supported Node version, or for E2B the SDK, keeps that link.
