# Agent Note: The web-auth supervisor stops whole workers and owns the provider credential

Status: implemented

## Problem

The [isolated worker](2026-12-22-isolated-web-auth-worker.md) serves one workspace after one assignment, and control sends project work to one supervisor endpoint. Nothing between them started a worker, stopped it, or held the model credential that the worker must not have. Control ends a login only after the supervisor confirms that each operation has stopped, and it closes the adapter for every user when one confirmation is missing. A wrong confirmation leaves work running for a blocked account; a missing one is an outage.

## Decision

**A library with one process interface.** `createSupervisor` returns HTTP listeners and takes a `WorkerHost` with `start`, `stop` and `stopAll`. The supervisor decides when a worker runs; the host decides how it is isolated and killed. The interface has two implementations: plain process groups for the example, and the service manager in the deployment.

**The worker process is the unit of cancellation.** A worker cannot say which operation its running work belongs to, so cancelling a request that may have started a turn stops the whole worker. An event stream is the exception while other operations exist, because a page reload must not end a turn. The confirmation waits for `WorkerHost.stop`. A failed stop produces no confirmation, and the worker stays unusable until a later stop succeeds.

**The supervisor stops all workers before it serves.** It keeps no state on disk. Because no earlier worker can run after that stop, it can truthfully confirm an operation id that it does not know.

**The end of the assignment response is the end of the process.** The worker leaves that response open. The supervisor then sees a crash at once, for every kind of host, without a second health protocol.

**Idle is asked, not guessed.** A finished request does not mean that no turn runs, and control keeps such an operation until the login ends. The supervisor asks the worker whether its agents are idle before it takes its place or stops it after the idle time.

**The relay forwards one request per protocol and model.** The worker's token selects the user. The relay accepts only the inference path of the configured protocol and only the configured models, and adds the credential. It refuses tools that run at the provider: such a tool can open any site with data from the workspace, which would bypass the site list that the deployment applies to the worker's network.

**Model use is limited per user, not per worker.** A user can open many workspaces, so a limit per worker would multiply with them. The limit counts requests in memory. It bounds a runaway loop, not cost.

## Alternatives considered

**Track the turn of each operation in the worker.** It would let a cancellation keep the other work of the same workspace. It needs a new protocol between the API layer and the agent loop, and an error in it would confirm work that still runs. The current rule costs one worker start.

**Queue a request until a worker place is free.** Control's own deadline would expire first and cancel the request, which then needs a confirmation. A refusal is immediate and the page can show it.

**Give the worker the provider credential with a restricted network.** Commands of the agent run as the worker's system user and could read it.

**Use an existing model gateway as the relay.** It would bring accounts, budgets and more protocols, and also a second service with its own credential store and updates. The relay needs three protocols that already exist in the provider profiles and about one hundred lines. A gateway remains the better choice when the deployment needs spending limits.

**Count tokens or cost for the limit.** Each protocol reports usage differently and only at the end of a stream, and the count must survive a restart. That belongs to an account ledger in control.

## Consequences

- One prompt cancelled by a logout ends every running operation of that workspace, also for another login of the same user.
- Every request limit starts again when the supervisor restarts. A deployment must not open to unknown users before each user has a spending limit.
- A background job does not make an agent busy, so it ends when its idle worker stops.
- A provider can still fetch an image or document URL that a message contains. The site list does not cover it.
- The relay counts requests, not connections, so the service manager must limit the connections of each worker.
- Control and the supervisor must restart together: a new control process does not know the operations of the previous one.
- Unit tests cover the supervisor against scripted workers. The example runs control, the supervisor and real worker processes, and blocks an account during a command. Neither covers the isolation of the processes.
