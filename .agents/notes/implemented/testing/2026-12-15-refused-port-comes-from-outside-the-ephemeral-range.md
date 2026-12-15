# Agent Note: The refused-connection case takes its port from outside the ephemeral range

Status: implemented

## Problem

The case `recovers from a true refused connection after the endpoint starts during backoff` in [transport-recovery.spec.ts](../../../../packages/llm/llm-retry/tests/transport-recovery.spec.ts) failed once on the macOS job of the Sandbox workflow with `expected [ 'TIMEOUT' ] to deeply equal [ 'TRANSPORT' ]` (issue #289). The case took 1,686 ms, about the configured 1,000 ms stream idle timeout plus the recovery attempt. The recovery server still received the single retried request.

The case chose its port by listening on port 0 and closing the server. That port returned to the kernel's ephemeral pool, which every forked Vitest worker draws from when it listens on port 0. When another worker binds the same port before the first request, that worker's server accepts the request and sends nothing, so the attempt ends at the stream idle timeout and is classified `TIMEOUT`. On macOS a recovery server bound to `127.0.0.1` can coexist with another process's wildcard listener on the same port, which explains why the recovery attempt still succeeded. A local run that held the port with an accepting listener during the first attempt reproduced the same assertion failure in about 1.2 s.

## Decision

- The case draws a random port from 20000-32767 and keeps the first one it can bind on `127.0.0.1`. Linux assigns ephemeral ports from 32768-60999 and macOS and Windows from 49152-65535 by default, so no `listen(0)` in a parallel worker can receive that port.
- The case subscribes to the `net.client.socket` diagnostics channel and records how each outbound connection to the port ends. It asserts `['ECONNREFUSED', 'connected']` before the failure codes, so a future failure states whether a listener accepted the first attempt or the refusal ended with another error.

## Alternatives considered

**Hold the port with a bound client socket until the retry.** Linux excludes such a port from `listen(0)`, but the macOS kernel does not check IPv4 sockets when it picks a port for a dual-stack IPv6 listener, and that listener accepts IPv4 connections to `127.0.0.1`.

**Probe the port with a connection at retry time.** On Windows a refused loopback connection can take seconds, which would delay the recovery server past the 100 ms backoff and add a second retry.

## Consequences

- A runner configured with an ephemeral range that includes 20000-32767 has the same exposure as before, and the connection assertion names the cause.
- A process that binds a fixed port in that range during the case can still accept the first attempt; no fixed port in the repository falls in it.
