# Agent Note: One process per workspace, assigned once over its own socket

Status: implemented

## Problem

The isolated project runtime sends project work to a supervisor, and the repository had only the disposable native supervisor of the tests, which runs its workers inside one Node process. A production deployment needs a worker that runs the real arx composition while it can read one workspace volume, reach no network and hold no credential. It was not known whether the composition starts and works under those restrictions.

Two properties of project storage also blocked the deployment. The volume directory name was a 64-character digest, too long for a Linux user name, so a service manager could not derive the worker's system user from it. The number of workspaces per user had no limit, while an open page keeps one worker per workspace running.

## Decision

**A package for the worker program.** `packages/bundle/web-auth` owns the worker process and its composition patch. The [supervisor](2026-12-23-web-auth-supervisor.md) is in the same package; the service manager units extend it later.

**The composition is the base bundle plus one patch**, applied by the existing profile loader without a user layer. The patch removes local history, account login, telemetry and the Web tools, and mounts the existing worker history provider and the services that the project API reads. Values that differ per worker come from `ctx.workerAssignment`, which the program provides before any row mounts; they are not environment variables, because a process that the agent starts can inherit those. The relay token is the exception: provider profiles accept a credential only by environment reference, and the subprocess layer removes such variables from every command. The settings file is not mounted and the profile is rebuilt at every start, because the agent can write `ARX_HOME` and either one would override the assignment in a later process.

**One assignment, on the serving socket.** The service manager starts the process on the first connection to its socket, so the first request is the assignment. It is final: a process that already has one answers 409, and a process that fails exits, even when the supervisor has disconnected. A worker therefore never serves two owners, and a replaced process cannot answer with the previous scope.

**One relay socket for history and models.** The worker has a private network namespace and reaches the supervisor only through a Unix socket. A forwarder of a few lines gives provider SDKs a loopback TCP address. The worker overwrites the endpoint and credential of every provider profile, and refuses profile headers, so a mistake in the supervisor's configuration cannot send traffic elsewhere or hand the worker a credential.

**`fixtureLoopback` covers this worker.** The history provider requires HTTPS except on loopback. Inside a private network namespace the loopback port is reachable only by the worker's own processes, so the documented scope of the option was widened instead of adding a second transport.

**Volume names have 30 hexadecimal characters and workspaces have a limit.** `workspaceVolumeName` keeps 120 bits of the same digest, so a collision remains infeasible, and leaves room for a one-letter prefix within 31 characters. `maxWorkspacesPerUser` is required, because no default suits every machine. The count runs in the existing per-user queue of project storage and includes workspaces removed from grouping, whose files and possible workers remain.

**Deleting a workspace releases its place and keeps its bytes.** The authenticated page had no control that deletes a workspace, and the `workspace.delete` RPC removed it only from the registry of its worker, so a user at the limit was stuck. The page, a USER HTTP route and the RPC now call one project storage operation that commits the identity tombstone. The files and logs stay on disk, because a mistaken click must not destroy work that the operator can still recover. Workspaces removed from grouping stay in the listing; hidden, they would hold a place that nobody can release.

## Alternatives considered

**Pass the assignment in the environment or in a file.** Child processes inherit the environment, and a file needs a writer with access to the worker's private directory. The socket already exists and only the supervisor can open it.

**Teach the history provider and every provider SDK to use a Unix socket.** It removes the forwarder, but the pi-ai adapter exposes no transport option, so it would need a patch in each SDK.

**Reuse a worker for another workspace of the same user.** It saves a start of about one second and requires proof that no state of the previous workspace remains in the process, its home or its temporary files.

**Keep the 64-character name and map it to a short one in the supervisor.** It adds a stored mapping that both sides must keep consistent. No production volume exists with the long name.

**Enforce the limit only at the supervisor.** The supervisor sees running workers, not workspaces, and would refuse a page that the user can already see.

## Consequences

- Project volumes created before this change keep the long name and are not found. Only disposable fixtures have them.
- Every deployment of project storage must set `maxWorkspacesPerUser`; the plugin refuses to load without it.
- The workspace limit does not bound disk use: repeated creation and deletion leaves directories for the operator, so a deployment with untrusted users needs a disk quota and a cleanup procedure.
- Deleting one workspace stops the running operations of all workspaces of that user, as every ownership deletion does.
- Code that the agent runs has the worker's system user, so it may read the relay token and the history capability from the worker's memory. It can then use the model, and read, extend and fork the history of its own workspace. The supervisor bounds model use per user, the service units restrict process tracing, and control treats worker history as written by the agent.
- The composition ran inside a transient systemd unit with a dynamic user, a private network and only its volume mounted: it booted in under one second, completed a tool turn, kept history only in the relay and used about 150 MB. That run is not automated in the repository.
- The behavior visible to the model has unit coverage of the real composition, and the [supervisor example](../../../../examples/web-auth-supervisor/README.md) records the assembled transcript.
