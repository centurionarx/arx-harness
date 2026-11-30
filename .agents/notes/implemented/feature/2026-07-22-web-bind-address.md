# Agent Note: Explicit web bind address

Status: implemented

## Problem

`arx web` binds every network interface even when its browser runs on the same machine. Local use therefore exposes an unauthenticated development server without an explicit operator choice, while remote-container and LAN-browser use still needs a supported way to accept non-loopback connections.

The HTTP carrier also hides the bind address inside `startWebServer()`, so alternate shells cannot state their own network policy at the package boundary.

## Decision

`arx web` binds `127.0.0.1` by default. The all-interface mode is superseded by [loopback-only local access](../architecture/2026-11-30-local-web-access-binds-loopback-only.md): the CLI rejects `--host 0.0.0.0`, the server schema rejects other values, and the server refuses `0.0.0.0` outside its authenticated access mode.

The web server's `host` is required. The carrier passes it to `node:http` without supplying a fallback, leaving each composition responsible for its bind; the schema admits only `127.0.0.1` and `0.0.0.0`, and the carrier refuses `0.0.0.0` outside its authenticated access mode.

## Alternatives considered

**Keep `0.0.0.0` as the default.** Rejected because ordinary same-machine use does not need network-wide reachability and should not acquire it implicitly.

**Use a boolean exposure flag.** Rejected because `--host 0.0.0.0` names the resulting socket behavior directly and matches the underlying server option without introducing a second term.

**Default inside `startWebServer()`.** Rejected because the carrier has multiple possible shells and no basis for choosing their deployment policy. Requiring `host` makes the choice visible at every assembly call.

## Consequences

Local `arx web` starts remain reachable at `http://127.0.0.1:3080`; a browser on another machine reaches them through an SSH tunnel. Neither the CLI nor the carrier accepts custom interface addresses or IPv6 modes. Server tests pin the loopback listen and the refusal of an unauthenticated all-interface bind, and the web smoke continues to exercise the default CLI path.
