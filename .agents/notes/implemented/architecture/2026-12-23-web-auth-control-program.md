# Agent Note: one control program with two sites and a private history server

Status: implemented

## Problem

The [supervisor](2026-12-23-web-auth-supervisor.md) and the [workers](2026-12-22-isolated-web-auth-worker.md) need the other half of the deployment: accounts, owned projects, session history and the pages. The services exist as plugins, and only examples and tests composed them. An operator had no program to start, no rule for the first start and no unit.

## Decision

**A fixed composition with one value per row.** `control.cordis.yml` lists the plugins, and the program computes the configuration of each row from one closed JSON schema. An operator cannot mount a plugin or leave out a check by editing the composition, and the relations between rows, such as the host name that three of them must accept, have one source.

**Three servers in one process.** The database, the journal and the leases have one writer, so the sites cannot be separate processes. The administrator's site and the history server are groups with their own `webServer` realm. A route of one group cannot appear on another server, and the history route has no address that a browser can reach through the proxy.

**The first start is another command.** Only `arx-control-initialize` may create a journal and a database. A normal start with missing data fails. If it could create them, a lost disk would look like a new deployment.

**The unit removes the lock of a killed control.** The journal leaves a lock file behind and refuses to guess whether its owner lives. systemd knows: it starts a unit only after every process of the previous run has ended. The initialization unit refuses to start while control runs. `Conflicts` was not used for this, because it would stop a working deployment on a mistyped command.

**The supervisor follows control.** A new control process does not know the operations of the previous one. A drop-in binds the supervisor to control, so a restart of control ends every worker.

**Control exits when it cannot confirm the end of an operation.** The runtime adapter then refuses all further work, for every user. Only a new control together with a new supervisor has no unknown operation, so the program ends with 1 and systemd replaces both. Control accepts requests before its own credentials are loaded and before the supervisor listens. A request in that interval is never sent, or gets a refused connection. Both prove that no operation exists, so the request fails and does not end the new control. A cancellation that is refused is [repeated until its deadline](../bug-fix/2026-12-24-control-waits-for-a-restarting-supervisor.md). Without this rule one active user could keep both programs restarting. The units have no start limit for the same reason: every user would wait for an operator.

**The error log names plugins and error classes, not messages.** A message can hold text of a user or of a provider. A line gives the plugin, the fixed text of the log call and the class of each object.

**The proxy tells clients apart by loopback address.** Control counts login attempts by the peer address of the connection and trusts no header, so that a client cannot choose its own identity. The nginx sample connects from a loopback address that it derives from the client's address.

## Alternatives considered

**An operator-edited `cordis.yml` as in other hosts.** It is flexible, and each edit can remove an access check without a sign.

**A trusted forwarding header.** It would need a rule for which peer may send it, in the identity API and in every later reader of the address. The bind address needs no change of the product.

**TLS in the program.** Certificate renewal, HTTP/2 and connection limits are the work of a proxy that most operators already run.

## Consequences

- The nginx sample serves IPv4 only. IPv6 clients would share one address, and one of them could then block the login of all others. Two IPv4 addresses that differ only in the first number share one limit.
- Control and the supervisor run on one machine, because the history server listens on loopback.
- An open page does not reconnect by itself after a restart of control. It reports that it could not check the session, and a reload continues it.
- Checked with a real browser in a disposable systemd 255: first password and forced change, invitation by mail, module grants, project, workspace, a command in an isolated worker, a reload during a command, sign-out during a command, a block during a command, refused access to another user's session, a killed control, a killed supervisor, and a start without the journal.
- CI covers the composition, both programs and the first start. It does not cover the units or a browser.
