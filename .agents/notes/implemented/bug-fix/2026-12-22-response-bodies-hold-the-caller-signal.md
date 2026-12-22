# Agent Note: Response bodies hold the caller's signal

Status: implemented

## Problem

An abort could leave a response body read running, with its connection open, when a garbage collection ran between the response headers and the abort. `fetch` builds an internal `Request` whose own `AbortController` follows the caller's signal through a `WeakRef`. When nothing keeps that `Request` alive, the collection breaks the link and later aborts do nothing. Two shipped paths reached that state:

- **Exa and Perplexity search on Node 22.** Both send `redirect: 'error'` so that credentials never follow a redirect. In Node 22's undici (6.21.2 in Node 22.19.0, 6.29.2 in 22.24.0) the in-flight transfer keeps the internal `Request` alive for `redirect: 'follow'` and `'manual'`, but not for `'error'`. Node 24.24.0 (undici 7.30.4) and 26.0.0 (undici 8.0.2) keep it alive in every redirect mode.
- **E2B `readBytes` and `streamText` on every supported Node version.** The E2B SDK builds a `Request`, passes that `Request`'s signal to `fetch`, and drops the `Request` once it returns the stream, so the link that breaks lies outside `fetch`.

Each was reproduced against a local server that sends headers and a partial body: with a forced collection before the abort, no search (6 of 6 per provider) and no streamed read (4 of 4 per method) settled, and the connection stayed open. Without the collection every abort worked.

## Decision

Pipe the body through a `TransformStream` with the caller's signal. The pipe registers its own listener on that signal, so an abort rejects the read with the signal's reason and cancels the transfer without depending on `fetch`.

- `abortableResponse` in `@arx-ai/arx-web` does this for the search providers, which read a whole `Response`. It is one function because both providers need it for the same reason.
- `openReadStream` in `@arx-ai/arx-fs-e2b` pipes the SDK's stream directly; both streamed reads go through it.
- Tests replace the transport with one that never observes the signal. That is the state the collection leaves behind, and it fails without the fix on every Node version, whereas a search test that forces a collection would pass unfixed on the Node 24 coverage job.

These paths were measured with a forced collection and need no change:

- The `llm-pi-ai` adapter with the DeepSeek, OpenAI, Anthropic, Google, and Mistral routes, stopped by the caller before the headers, by the caller during the body, and by the stream idle timeout. Their clients call `fetch` with a URL and the default redirect mode.
- The `/api` HTTP bridge, whose pending call keeps its `Request` alive while the handler's work is reachable.

`arx-github` also sends `redirect: 'error'`, and already cancels its reader from its own abort listener.

## Alternatives considered

**Send `redirect: 'manual'` and refuse a 3xx status.** It works on Node 22 today only because of which objects undici's closures happen to reference, and it replaces the transport's refusal of redirects with a check in every provider.

**Race the body read against the signal.** The caller would settle, but the transfer would stay open until the server ended it.

**Wrap the global `fetch` or install a newer undici.** Either changes every request in the process to repair three call sites.

## Consequences

- A new credential-bearing web provider must wrap its response; [packages/web/AGENTS.md](../../../../packages/web/AGENTS.md) states the rule.
- The wrapped response has an empty `url`. No provider reads it.
- `abortableResponse` can be removed when Node 22 leaves the supported range. The E2B pipe can be removed only when the SDK or Node keeps that link.
