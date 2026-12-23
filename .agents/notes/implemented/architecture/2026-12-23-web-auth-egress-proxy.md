# Agent Note: Squid limits the internet access of web-auth workers to a list of sites

Status: implemented

## Problem

Workers [isolated by systemd](2026-12-23-web-auth-systemd-units.md) have no network, so package managers and git fail. Open internet access would let a command send the workspace anywhere, reach the machine's internal network and read the metadata service of the cloud provider.

## Decision

**A worker keeps its network namespace without a route.** Internet access is one more Unix socket in the worker, bound to a forwarder per worker, which can connect only to a proxy on the machine's loopback. A failure of the proxy therefore ends internet access and cannot open it.

**Squid holds the site list.** It accepts only `CONNECT` to port 443 of a listed name, refuses names that resolve to internal addresses, and compares the name in the TLS hello with the `CONNECT` name before it opens the connection. A missing name is a refusal. Squid's own server-name check falls back to the `CONNECT` name when the hello has none, so a small external check requires the name to be present.

**Nothing is decrypted.** Decryption would need a certificate authority inside every worker and would give the proxy the credentials that users type into their commands. The cost is that the `Host` header stays unchecked; the package README states this limit.

**Two layers refuse internal addresses.** Squid checks the resolved address, and the kernel filters the same ranges for the Squid unit. A test keeps the two lists equal. Loopback stays open in the kernel filter, because the forwarders and the local resolver use it.

**Internet access is a drop-in.** The worker unit itself mounts no internet socket. A command can speak to a mounted socket without the proxy variables, so leaving `egressSocket` out of the supervisor configuration would not close the way.

## Alternatives considered

**A proxy in the supervisor.** It would add parsing of hostile input to the process that holds the provider credentials, and code for the TLS hello that Squid already has.

**Firewall rules by address.** Sites behind content delivery networks change their addresses and share them with other sites.

**A route in the namespace with DNS filtering.** A command can connect to an address without a lookup.

## Consequences

- The deployment runs one more network-facing program and must install its security updates.
- Clients must support an HTTPS proxy through environment variables. SSH and plain HTTP do not work.
- A refused site shows a certificate error in the client, because the refusal happens inside the TLS connection.
- Measured in a disposable systemd 255 with Squid 6.14, real workers and local servers under listed names: `npm install`, `git clone` and `git push` work; an unlisted name, a listed name with an internal address, a hello without a name or with another name, plain HTTP, a direct connection and every request while Squid is stopped are refused.
- CI covers the rule order, the name check and the equality of the two address lists, not Squid itself.
