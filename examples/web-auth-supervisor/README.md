# Isolated web-auth deployment

A keyless composition of the authenticated Web deployment: the real control services, the [supervisor](../../packages/bundle/web-auth/README.md#supervisor) and one worker process per workspace. A scripted local model server takes the place of the provider. Accounts, credentials, files and processes are created for the run and removed after it.

Run from the repository root on Linux or macOS, after `pnpm run build`:

```sh
pnpm run test:auth:supervisor:snapshot
```

[scenario.ts](scenario.ts) runs a command for each of two users, and tries to open one user's session as the other. Then the second user leaves a page during a command, which must continue, reloads a page with an open event stream until a turn of twelve commands ends, and loses the worker during another command, after which the same session must continue. Last, the administrator blocks the first user while a command still runs. The [expected output](snapshot.expected.md) records the result of each step and the complete first turn as the model received it.

[process-host.ts](process-host.ts) starts every worker as a process group of the calling user. It shows the process interface and the stop guarantee, not isolation: both workers can read each other's files here. A production host must add the system user, mounts, network namespace and limits that the [worker](../../packages/bundle/web-auth/README.md) requires.
