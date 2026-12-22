# Agent Note: The refused-connection case takes its port from outside the ephemeral range

Status: implemented

## Problem

The case `recovers from a true refused connection after the endpoint starts during backoff` in [transport-recovery.spec.ts](../../../../packages/llm/llm-retry/tests/transport-recovery.spec.ts) failed once on the macOS job of the Sandbox workflow with `expected [ 'TIMEOUT' ] to deeply equal [ 'TRANSPORT' ]` (issue #289). The case took 1,686 ms, about the configured 1,000 ms stream idle timeout plus the recovery attempt. The recovery server still received the single retried request.

The case chose its port by listening on port 0 and closing the server. That port returned to the kernel's ephemeral pool, which every forked Vitest worker draws from when it listens on port 0. The failing run recorded no socket outcome, so its cause is inferred; the most likely cause is that another worker bound the same port before the first request, accepted the request and sent nothing, so the attempt ended at the stream idle timeout and was classified `TIMEOUT`. On macOS a recovery server bound to `127.0.0.1` can coexist with another process's wildcard listener on the same port, which is consistent with the recovery attempt still succeeding. A TCP self-connect gives the same result: when the kernel picks the destination port as the client's own local port, the connection completes with no listener. A self-connect needs a destination port inside the ephemeral range. A local run that held the port with an accepting listener during the first attempt reproduced the same assertion failure in about 1.2 s.

## Decision

- The case draws a random port from 20000-32767 and keeps the first one that it can bind on `127.0.0.1` and that refuses a connection to `127.0.0.1`. Linux assigns ephemeral ports from 32768-60999 and macOS and Windows from 49152-65535 by default, so no `listen(0)` in a parallel worker can receive that port and no client socket can take it as its local port. The bind check excludes ports the recovery server cannot bind, such as a Windows excluded port. The connection check excludes a port held by a wildcard listener, which on macOS does not stop the `127.0.0.1` bind.
- The case subscribes to the `net.client.socket` diagnostics channel and records how each outbound connection to the port ends. It asserts `['ECONNREFUSED', 'connected']` before it awaits the recovery server and before the failure codes, so a future failure states whether the first attempt connected or the refusal ended with another error. When the port is still taken at retry time on Linux, the recovery server's bind fails with `EADDRINUSE`; the same assertion reports that error with the connection outcomes.

## Alternatives considered

**Hold the port with a bound client socket until the retry.** Linux excludes such a port from `listen(0)`, but the macOS kernel does not check IPv4 sockets when it picks a port for a dual-stack IPv6 listener, and that listener accepts IPv4 connections to `127.0.0.1`.

**Probe the port with a connection at retry time.** The connection assertion already reports a port that is taken by then, so the probe adds no information. It also delays the recovery server's bind, and a bind later than the 100 ms backoff makes the second attempt fail and adds a second retry. A loopback refusal is normally immediate, on Windows because libuv turns off SYN retransmission for loopback connections, so that delay matters only on a host where the refusal is slow.

## Consequences

- A runner configured with an ephemeral range that includes 20000-32767 has the same exposure as before, and the connection assertion names the cause.
- A process that binds a fixed port in that range after the port is chosen can still accept the first attempt; no fixed port in the repository falls in it.
