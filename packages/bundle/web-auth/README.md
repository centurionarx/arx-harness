# `@arx-ai/arx-web-auth`

The authenticated Web deployment as three programs: [control](#control) with accounts, session history and the pages; the [supervisor](#supervisor), which starts and stops workers and holds the provider credentials; and one isolated worker for each open workspace of a user. The [systemd units](#systemd-units) run them on one Linux machine, and the [installation guide](../../../docs/cookbook/deploying-web-auth.md) gives the order of the steps. The [runnable example](../../../examples/web-auth-supervisor/README.md) composes the parts without isolation.

A worker process serves one workspace of one user: it receives its assignment once from the supervisor, boots the arx composition with [`worker.patch.yml`](worker.patch.yml) over [`arx-base`](../base/README.md), and answers the [isolated runtime protocol](../../host/isolated-project-runtime/README.md) on the same socket. The supervisor and control are also libraries (`@arx-ai/arx-web-auth/supervisor`, `@arx-ai/arx-web-auth/control`) for other hosts.

The worker program isolates nothing itself; the [units](#systemd-units) do. Any other service manager must give the process its own system user, mounts, private network namespace and resource limits, and must bind the workspace volume at the same absolute path that control records as the session cwd. The agent's commands run as the same system user as the worker. Unless the service manager restricts process tracing or the command sandbox hides the worker, they can read its memory; see [Trust](#trust).

## Worker process interface

`arx-web-auth-worker` takes no arguments. It reads:

- **file descriptor 3** — a listening socket that only the supervisor can open. The worker does not authenticate its peer.
- **working directory** — the assigned workspace volume, the only cwd that its sessions can have.
- **`ARX_HOME`** — required, a writable directory of this worker alone. The worker deletes and rebuilds its own profile there at every start and mounts no settings file, so content that an earlier process left cannot change the providers or the composition.

The first POST to `/_arx/assign` carries the assignment as JSON ([`workerAssignmentSchema`](src/index.ts)): the worker id, the owner scope, the history capability of the request that caused the start, the relay's Unix socket and token, the optional [internet socket](#internet-access), the provider profiles, the default model and the history limits. Unknown fields are refused.

| State | `/_arx/assign` | Every other request |
| --- | --- | --- |
| Not assigned, or booting | 200 after boot, with a response that stays open; 409 for a second assignment | 503 |
| Serving | 409 | `/_arx/idle` answers 204 when no agent is busy and 409 otherwise. `/_arx/settled/<operation id>` answers 204 once the closed request of that operation has ended, and the worker refuses the id from then on. Owner-scoped API; unary responses from the API carry `x-arx-quiescent`, event streams and refusals do not |
| Assignment refused or boot failed | 500 with an empty body, then the process exits with 1, also when the sender has disconnected | 503 |

An assignment is final, so a process never changes its workspace or user. The worker never ends the response of an accepted assignment, so its end tells the supervisor that the process ended. The cause of a failed assignment can name operator configuration and is written only to stderr. SIGTERM closes the socket and disposes the composition; the service manager owns the deadline and the kill. The exit code is 0, or 1 when the composition reported an error while it stopped, for example because control refused the last history writes. Error lines on stderr name the reporting plugin and the class of each logged error, never the message, which can quote user content.

## Relay

The worker reaches nothing but the relay socket. It listens on a loopback port of its own network namespace and forwards every connection to that socket, because provider SDKs need a TCP address. Two paths exist on the relay:

- `/_arx/worker-history` — session history in control, with the capability of the current request.
- `/_arx/model/<encoded provider route>/…` — model requests with `Authorization: Bearer <relayToken>`. The worker replaces `baseURL` and `apiKeyEnv` of every provider profile and refuses an assignment whose profile has `headers`, so the supervisor adds real endpoints and credentials only on its side of the relay. The relay token identifies the worker; it opens nothing outside the relay.

## Supervisor

`createSupervisor(config, host, log)` returns two HTTP listeners: `control` answers the isolated runtime protocol for control, and `relay` serves the workers' relay socket. The caller opens both servers and protects the control one with TLS. A `WorkerHost` starts and kills the processes; its `stop` must resolve only when neither the worker nor anything that it started can still run, because control ends a login on that confirmation. Its `start` must always settle, with its own deadline: the supervisor never stops a process whose start is pending, so a start that never settles leaves its cancellation unconfirmed.

- **Start** — before it serves, the supervisor stops every worker that an earlier supervisor process left. Restart the supervisor whenever control restarts: a new control process does not know the operations of the old one, so nothing would cancel them.
- **Requests** — a scoped request starts the worker of its workspace when none runs. Control's credential never reaches a worker, and only listed headers pass in either direction. A request without a workspace goes to a running worker of the user, and is refused when there is none.
- **Cancellation** — the confirmation waits until the work has stopped. Any request that did not declare itself quiescent may have started a turn, so its cancellation stops the whole worker. A request that leaves no running work, which is an event stream, a read, a new session or an answer to a question, ends alone while the worker has another request of the same workspace and confirms the end of this one. A page reload therefore does not end a turn: the worker's history calls move to a lease that is still live. Work of a page that was abandoned while it changed something else, such as a rename, still stops the worker. When the stop fails, the answer is 503 without a confirmation. The next request for that workspace, a cancellation that must stop the worker, a new workspace that needs its place, and the end of the supervisor try the stop again.
- **Capacity** — `maxWorkers` bounds the processes of the machine. A new workspace takes the place of the longest unused worker whose agents are idle, and is refused with 503 when there is none. The header `x-arx-not-started` of a refusal tells control that no worker received the request; a stopping supervisor refuses everything with it. A user's session list needs a worker for each of the user's workspaces at the same time, so `maxWorkers` must cover the users expected at one time multiplied by control's `maxWorkspacesPerUser`. A worker without requests and with idle agents stops after `idleWorkerMs`.
- **Model use** — the relay exchanges the worker's token for the operator's credential and forwards only the inference request of the configured protocol, for the models of the profile. A request, its messages and their content may have only the fields and types that the model adapters send, and the relay forwards the values that it checked, not the received bytes. It therefore refuses tool schemas that refer to an address, and tools that the provider runs itself, such as Web search or remote MCP servers, and images or documents by URL or stored file id: with these, the provider reaches sites that the deployment's network rules do not see. Requests of the Responses protocol always tell the provider not to store the answer. A new field of a model adapter needs an entry in [`relay.ts`](src/relay.ts). `requestsPerHour` and `concurrentRequests` apply to one user over all workspaces and count refused requests as well; a request over a limit receives 429. The hour is a fixed window, so twice the limit can run around its end. Error answers of a provider lose every occurrence of the configured credential.

The deadlines depend on each other. `startTimeoutMs` bounds the start of a process and its boot, and control's `requestTimeoutMs` must exceed it, because the first request of a workspace waits for that start. `probeTimeoutMs` bounds each question to a running worker; no answer means busy, or not ended. Control's `cancellationTimeoutMs` must exceed the longest `WorkerHost.start` and `WorkerHost.stop` together plus `probeTimeoutMs`. To stay open during a restart of the supervisor, it must also cover the stop of all workers, the pause of the service manager and the start of the supervisor.

The configuration contains the provider credentials and control's credential. Only the supervisor's own system user may read it.

## Control

`arx-web-auth-control <configuration>` mounts [`control.cordis.yml`](control.cordis.yml): the [identity database](../../identity/web-identity-sqlite/README.md) and its [journal](../../identity/identity-authority-journal/README.md), [project storage](../../identity/project-storage/README.md), the session history, the [isolated runtime](../../host/isolated-project-runtime/README.md) that calls the supervisor, and three HTTP servers on loopback. It runs no agent and no command, and it has no provider credential.

| Server | Serves |
| --- | --- |
| `user` | The pages and the API of the users. |
| `admin` | The page of the administrator, under another host name. It has no project route, and a login of one site is not valid on the other. |
| `historyPort` | The history route of the supervisor and nothing else. |

The servers have no TLS. The HTTPS proxy of the operator must keep the `Host` header, forward WebSocket upgrades, not buffer responses, and connect from a different loopback address for each client, because control counts login attempts per peer address and trusts no forwarding header. [`nginx.conf`](systemd/nginx.conf) does this.

With a second argument, the path of a file with a password, the program creates the journal, the database and the administrator account, and ends. The administrator must change this password at the first login. A repeated call leaves an existing administrator unchanged. A normal start never creates a journal or a database: it refuses to start when one is missing, because that means lost data. The journal is what stops an old backup of the database from reviving removed accounts.

The configuration is one JSON object, [`controlConfigSchema`](src/control.ts). It contains the identity key, the credential for the supervisor and the mail key, so only control's own system user may read it. `RUNTIME_DIRECTORY` names a private directory, in memory where possible, into which the program writes these keys as files with mode 0600, because the providers accept only files.

When the supervisor restarts, control repeats its cancellations until the new supervisor confirms them, for at most `cancellationTimeoutMs`. When a worker operation ends without a confirmation, control ends with 1, and the service manager starts control and the supervisor again. Until the supervisor listens, control answers requests for a worker with 503 and logs the refused connection once. Error lines on stderr name the reporting plugin and give only the class of an error and the type of any other object. Control does not start when the built pages are missing, and names the file.

A restart of control ends every running turn, because the supervisor must restart with it. Logins and stored history remain. An open page then shows that it could not check the session, and works again after a reload. Messages that waited in the queue of a session remain too: they appear when the session is opened again, and wait until something starts a turn, such as a new message or a resumed goal.

## systemd units

[`systemd/`](systemd) holds the units and the polkit rule of a Linux deployment with systemd 255 or later and cgroup v2. They are files to copy, not an installer, and nothing in the package enables them.

| Unit | Purpose |
| --- | --- |
| `arx-control.service` | Control. It alone reads its configuration and writes accounts and history. |
| `arx-control-initialize.service` | The first start of a deployment, with the administrator's first password. It never runs beside control. |
| `arx-supervisor.service.d/control.conf` | Drop-in that stops and starts the supervisor together with control. |
| `arx-supervisor.service` | The supervisor. It alone reads the configuration, through `LoadCredential`. A missed watchdog or a failure restarts it, and systemd stops every worker first. Control then restarts too when it cannot confirm the end of a request. |
| `arx-worker@<volume>.socket`, `.service` | One worker for one workspace volume. The supervisor starts the socket; the first connection starts the service. |
| `arx-relay.socket` | The supervisor's relay socket, open to the group `arx-relay` alone. |
| `arx-relay@<volume>.socket`, `.service` | One forwarder per worker with at most 64 connections, so a worker can use up only its own. |
| `arx-egress@<volume>.socket`, `.service` | One forwarder per worker to the internet proxy, with the same limit. |
| `arx-worker@.service.d/internet.conf` | Drop-in that gives the workers this socket. Without it, workers have no network. |
| `arx-squid.service`, `squid.conf` | The [internet proxy](#internet-access) with the site list. |
| `arxworkers.slice` | Contains the workers and nothing else. |
| `nginx.conf` | HTTPS for the two sites, as a sample for the operator's proxy. |
| `50-arx-supervisor.rules` | Lets the user `arx-supervisor` start and stop worker instances and no other unit. |

A worker has a dynamic system user, no capabilities, a private network namespace without a route, its own volume at `/var/lib/arx/volumes/<volume>`, and no view of other volumes, of `/etc/arx` or of other users' processes. The volume lives in `/var/lib/private/arx-worker/<volume>` on the machine; systemd keeps a link to it in `/var/lib/arx-worker`. Its home is private and new for every process. Memory, processes and CPU are limited; change the values with a drop-in.

The host confirms a stop only when the kernel reports the worker's control group empty, because a unit can be stopped while a process of it remains.

The units expect these paths and accounts:

- `/opt/arx/node/bin/node` and `/opt/arx/current/node_modules/@arx-ai/arx-web-auth` — Node and the installed package.
- `/opt/arx/node/libexec/worker-node` — a copy of the same Node binary with mode 0711. The kernel then hides the worker's memory and environment from commands that run as the same user. A worker does not start when its user can read the file; the journal of its unit then names the reason.
- `/etc/arx/supervisor.json` — the configuration, readable by root alone.
- `/etc/arx/control.json` — the configuration of control, readable by root alone.
- `/etc/arx/supervisor-ca.pem` — the certificate that control accepts for the supervisor, or its issuer.
- the system users `arx-control` and `arx-supervisor` and the system group `arx-relay`.

Control keeps its data in `/var/lib/arx-control`, the journal in `/var/lib/arx-authority`, and an empty directory per workspace in `/var/lib/arx/volumes`.

The configuration of the supervisor is one JSON object:

- `listen` — `host` and `port` for control.
- `tls` — `cert` and `key` of that address as PEM text.
- `systemd` — `socketDirectory` is `/run/arx-worker`, `controlGroup` is `/sys/fs/cgroup/arxworkers.slice`, and `commandTimeoutMs` must exceed twice the `TimeoutStopSec` of the worker unit.
- `supervisor` — [`supervisorConfigSchema`](src/supervisor.ts); `relaySocket` is `/run/arx-relay.sock` and `egressSocket` is `/run/arx-egress.sock`, the paths inside a worker. `egressSocket` belongs to the drop-in for [internet access](#internet-access): set both or neither.

An invalid configuration ends the program before it starts or stops anything, and the message names the field without its value. To stop the deployment, stop `arx-control.service`, `arx-supervisor.service` and `arx-relay.socket` together: a connection to the open relay socket starts the supervisor again.

## Internet access

With the drop-in `internet.conf` and `egressSocket` in the configuration, commands of the agent reach the sites of a list over HTTPS and nothing else. The drop-in opens the way: with `egressSocket` missing, commands only lack the proxy variables. Without the drop-in there is no network, and a configured `egressSocket` leads nowhere. A worker has no route, so its only way out is the forwarder `arx-egress@<volume>`, which connects to [Squid](systemd/squid.conf) on the loopback of the machine. The worker sets `HTTPS_PROXY` and `NO_PROXY` for its commands; curl, git and npm read them. When Squid is down, commands have no internet access.

Squid accepts only `CONNECT` to port 443 of a listed name whose addresses are public. It then reads the name in the TLS hello and opens the connection only when that name is present and equals the `CONNECT` name. It does not decrypt the traffic. The kernel applies the same address ranges to the Squid unit as a second check, apart from loopback.

The proxy expects:

- `/usr/sbin/squid` 6 or later with OpenSSL support (`squid-openssl` on Debian and Ubuntu) and the user `proxy`. Disable the unit that the distribution package enables; it has another configuration.
- `/etc/arx-egress/squid.conf` — a copy of [`squid.conf`](systemd/squid.conf).
- `/etc/arx-egress/allowed-sites` — one name per line. A leading dot includes the subdomains. Run `systemctl restart arx-squid` after a change; open connections end.
- `/etc/arx-egress/unused.pem` — any self-signed certificate with its key, readable by `proxy`. The configuration syntax requires it.

Squid parses input from the workers, so install the security updates of the operating system for it without delay. Its access log is in the journal of `arx-squid.service` and names the site and the time, not the worker.

A command that asks for another site sees a certificate error or a closed connection, because Squid can answer only inside the TLS connection. The access log then has a `TCP_DENIED` line with the name.

The list limits where data goes, not what is sent:

- **A listed site can receive the workspace's content.** Commands can upload to every site of the list that accepts uploads, with an account that they know. List only sites whose operators and users may receive that content.
- **The `Host` header is not checked.** It is inside the encrypted connection. When a listed site shares its servers with other sites, a command can name one of those in the header and the servers may answer for it. Do not list names of a content delivery network that serves other customers under the same address.
- **An encrypted hello counts with its outer name.** Squid refuses it when the outer name differs from the `CONNECT` name and cannot see a different inner name.

## Trust

Treat everything the worker sends as written by the agent. Commands share its loopback port and its system user, so they may obtain the relay token and the current history capability while the worker runs. With them they can send model requests, which the relay bounds per user, and read every session of this workspace, append events and create forks; stored events cannot be changed or deleted. They gain no access to another workspace, because control checks each capability against its scope. The relay token is absent from the environment of commands, and descriptor 3 is not inherited; both only make this harder. A command that gains control of the worker process itself could also declare a request quiescent that left work running. Control then ends its lease, and that work can outlast a logout or a block until the supervisor stops the worker after `idleWorkerMs`. It still has no history access, because control refuses the ended lease.

## Model Experience

### Isolated worker composition

#### What the model sees

The base composition with this persona, with the [guidance for clickable file names](../../client/ui-deliverables/README.md), and without the Web, subagent and workflow tools; commands, files and searches run in the assigned volume.

##### Persona

```markdown
You are a coding agent powered by the {{model}} model. Your working directory is {{cwd}}.
```

#### Token effect

Fixed: one persona sentence and the file name guidance, minus the schemas and the guidance of the tools that the worker does not mount.

#### KV Cache effect

Prefix-stable: the persona and the tool list do not change during the life of a worker, and a later worker of the same workspace composes the same prefix for the same model.

## Known Limitations and Deferred Work

- **The units are not exercised in CI** — tests cover the program, its `systemctl` calls and the polkit rule. The isolation itself needs a machine with systemd and is checked by hand.
- **One machine** — the history server listens on loopback, so control and the supervisor run on the same machine.
- **Files of a deleted workspace remain** — control removes its own records; the operator removes the directory in `/var/lib/private/arx-worker`.
- **Volumes have no size limit** — one workspace can fill the file system that holds `/var/lib/private/arx-worker`. The operator sets a quota there.
- **Model limits are not a spending limit** — they count requests, not tokens or money, and restart from zero with the supervisor. Do not open a deployment to unknown users until each of them has a spending limit.
- **One worker can use up the relay socket** — the supervisor does not count connections. The service manager must limit them per worker.
- **An idle stop ends background jobs** — a job that outlives its turn does not make an agent busy, so it ends with the worker after `idleWorkerMs` or when another workspace needs the place.
- **No Web tools** — Web search and fetch are not mounted. Commands reach at most the sites of the [list](#internet-access), and SSH and plain HTTP do not work.
- **No question form** — neither the base composition nor the worker mounts `ask_user_question`, so the agent can ask only in an ordinary message, and the user answers in the chat. The plan mode guidance of the base composition still names the tool, so the model can call it and gets the error `unknown tool "ask_user_question"`. The turn continues. The request to approve a finished plan uses `exit_plan_mode` and still appears. Support needs the `@arx-ai/arx-tool-ask-user` row in the worker composition.
- **No subagents and no workflows** — control stores only sessions that it allocated, and a child session gets its id in the worker. The tools that start children are therefore not mounted. Support needs an allocation of child sessions in control.
- **Linux only** — the process needs an inherited listening descriptor and a Unix-domain relay socket.
- **User settings do not persist** — no settings provider is mounted, so a saved default model lasts as long as the process.
- **Local records last as long as `ARX_HOME`** — message feedback and other stored records live in the worker's own directory and are lost when the deployment removes it. Session history is in control and is not affected.
- **A damaged `ARX_HOME` stops later workers of its workspace** — if a command replaces a link under `profiles/node_modules` with a directory, the next worker refuses to boot and names the path. The operator clears the directory, or the deployment gives each process a fresh one.
- **`workspace.list` names one workspace** — the worker knows only its own; control merges the answers of a user's workers.
