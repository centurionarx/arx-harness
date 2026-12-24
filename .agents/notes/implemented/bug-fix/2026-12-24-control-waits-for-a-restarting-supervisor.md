# Agent Note: Control waits for a restarting supervisor and removes sessions that never started

Status: implemented

## Problem

Two failures of a request to the supervisor had a larger effect than the request.

- A user left a page while its request was being sent, and the supervisor was restarting. Control could not know whether the request had arrived, so it sent a cancellation. The connection was refused, control closed the runtime for every user, and the web-auth control program ended. The same happened when a restart of the supervisor broke a kept connection.
- `session.create` registers the session before a worker creates it. When the supervisor refused the request, for example because every worker place was in use, the user's list kept an empty session.

## Decision

**Control repeats a cancellation until `cancellationTimeoutMs` while the supervisor restarts.** That is the case when the connection fails, or when a stopping supervisor answers with `x-arx-not-started`: it accepts connections until its workers have stopped, but confirms nothing. Repeating is safe, because a cancellation has the same result each time. A supervisor stops every earlier worker before it listens, so its later confirmation of an operation that it does not know is true. The confirmation stays mandatory: without one before the deadline, control closes as before. A supervisor that runs and answers with another error could not stop a worker, so that answer still closes control at once. A control that is stopping does not repeat, because the supervisor stops first and its absence would delay every stop.

**The index row is removed only when no worker can have received the request.** That is certain in three cases: control did not send it, the connection was refused, or the supervisor says so with `x-arx-not-started`. The supervisor sends this header when it is stopping or had not chosen a worker for the request. After a timeout, a broken connection or an error answer, a worker can hold the session, so the row stays. The header also saves the cancellation of an operation that does not exist.

**The ownership record stays.** Its deletion is a revocation, which stops every running operation of the user. The record alone is not listed.

## Alternatives considered

**Treat a refused cancellation as confirmed.** Workers of another service manager can outlive their supervisor, so their work would continue without a confirmation.

**Register the session after the worker created it.** The worker reads the creation header from control while it creates the session.

**Read a 503 of the supervisor as proof.** It sends the same status when a worker had received the request.

## Consequences

- A logout during a restart of the supervisor takes until the supervisor listens. When it does not return, control closes only after the deadline, not at once.
- An uncertain creation can still leave an empty session in the list. The user can delete it.
- The tests in `packages/host/isolated-project-runtime/tests/runtime.spec.ts` cover a supervisor that returns, one that stays away, a stop of control, and the certain and uncertain creations.
