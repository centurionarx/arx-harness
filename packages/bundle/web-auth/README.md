# `@arx-ai/arx-web-auth`

The isolated project worker of the authenticated Web deployment. One process serves one workspace of one user: it receives its assignment once from a supervisor, boots the arx composition with [`worker.patch.yml`](worker.patch.yml) over [`arx-base`](../base/README.md), and answers the [isolated runtime protocol](../../host/isolated-project-runtime/README.md) on the same socket. The supervisor and the service manager units that start this process are not part of the package yet.

The package isolates nothing. The service manager must give the process its own system user, mounts, private network namespace and resource limits, and must bind the workspace volume at the same absolute path that control records as the session cwd. The agent's commands run as the same system user as the worker. Unless the service manager restricts process tracing or the command sandbox hides the worker, they can read its memory; see [Trust](#trust).

## Process interface

`arx-web-auth-worker` takes no arguments. It reads:

- **file descriptor 3** — a listening socket that only the supervisor can open. The worker does not authenticate its peer.
- **working directory** — the assigned workspace volume, the only cwd that its sessions can have.
- **`ARX_HOME`** — required, a writable directory of this worker alone. The worker deletes and rebuilds its own profile there at every start and mounts no settings file, so content that an earlier process left cannot change the providers or the composition.

The first POST to `/_arx/assign` carries the assignment as JSON ([`workerAssignmentSchema`](src/index.ts)): the worker id, the owner scope, the history capability of the request that caused the start, the relay's Unix socket and token, the provider profiles, the default model and the history limits. Unknown fields are refused.

| State | `/_arx/assign` | Every other request |
| --- | --- | --- |
| Not assigned, or booting | 204 after boot; 409 for a second assignment | 503 |
| Serving | 409 | Owner-scoped API; unary responses from the API carry `x-arx-quiescent`, event streams and refusals do not |
| Assignment refused or boot failed | 500 with an empty body, then the process exits with 1, also when the sender has disconnected | 503 |

An assignment is final, so a process never changes its workspace or user. The cause of a failed assignment can name operator configuration and is written only to stderr. SIGTERM closes the socket and disposes the composition; the service manager owns the deadline and the kill. The exit code is 0, or 1 when the composition reported an error while it stopped, for example because control refused the last history writes. Error lines on stderr name the reporting plugin and the class of each logged error, never the message, which can quote user content.

## Relay

The worker reaches nothing but the relay socket. It listens on a loopback port of its own network namespace and forwards every connection to that socket, because provider SDKs need a TCP address. Two paths exist on the relay:

- `/_arx/worker-history` — session history in control, with the capability of the current request.
- `/_arx/model/<encoded provider route>/…` — model requests with `Authorization: Bearer <relayToken>`. The worker replaces `baseURL` and `apiKeyEnv` of every provider profile and refuses an assignment whose profile has `headers`, so the supervisor adds real endpoints and credentials only on its side of the relay. The relay token identifies the worker; it opens nothing outside the relay.

## Trust

Treat everything the worker sends as written by the agent. Commands share its loopback port and its system user, so they may obtain the relay token and the current history capability while the worker runs. With them they can send model requests, which the relay must bound per worker, and read every session of this workspace, append events and create forks; stored events cannot be changed or deleted. They gain no access to another workspace, because control checks each capability against its scope. The relay token is absent from the environment of commands, and descriptor 3 is not inherited; both only make this harder.

## Model Experience

### Isolated worker composition

#### What the model sees

The base composition with this persona and without the Web tools; commands, files and searches run in the assigned volume.

##### Persona

```markdown
You are a coding agent powered by the {{model}} model. Your working directory is {{cwd}}.
```

#### Token effect

Fixed: one persona sentence, minus the schemas of the Web tools that the worker does not mount.

#### KV Cache effect

Prefix-stable: the persona and the tool list do not change during the life of a worker, and a later worker of the same workspace composes the same prefix for the same model.

## Known Limitations and Deferred Work

- **No supervisor yet** — nothing in the repository assigns this worker outside tests, so no runnable example or assembled transcript covers it until the supervisor lands.
- **No network** — Web search and fetch are not mounted, and package managers fail unless the deployment adds an egress path.
- **Linux only** — the process needs an inherited listening descriptor and a Unix-domain relay socket.
- **User settings do not persist** — no settings provider is mounted, so a saved default model lasts as long as the process.
- **Local records last as long as `ARX_HOME`** — message feedback and other stored records live in the worker's own directory and are lost when the deployment removes it. Session history is in control and is not affected.
- **A damaged `ARX_HOME` stops later workers of its workspace** — if a command replaces a link under `profiles/node_modules` with a directory, the next worker refuses to boot and names the path. The operator clears the directory, or the deployment gives each process a fresh one.
- **`workspace.list` names one workspace** — the worker knows only its own; control merges the answers of a user's workers.
