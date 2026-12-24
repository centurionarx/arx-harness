# Agent Note: systemd isolates and kills web-auth workers

Status: implemented

## Problem

The [supervisor](2026-12-23-web-auth-supervisor.md) decides when a worker runs and needs a host that isolates each worker and can prove that a stopped one is gone. Commands of the agent run inside the worker as its own user. They must not reach another workspace, the provider credential, the machine's network or the supervisor.

## Decision

**systemd owns isolation, limits and the kill.** One template unit describes a worker, and the host module runs `systemctl start` and `systemctl stop`. The repository adds no container runtime and no privileged helper: the supervisor is an unprivileged user, and a polkit rule lets it start and stop only instances whose name has the form of a workspace volume.

**An empty control group is the proof of a stop.** `systemctl stop` can return while a process that ignored the kill remains. The host reads `cgroup.events` of the worker and confirms only `populated 0` or a removed group.

**Workers cannot outlive the supervisor.** Their units are bound to `arx-supervisor.service`, so systemd stops them when the supervisor stops, crashes or misses its watchdog. The next supervisor stops the slice again before it serves.

**The worker's Node binary is not readable.** Commands share the worker's user, so file permissions cannot protect its memory. The kernel makes a process non-dumpable when its user cannot read the program file. That closes `/proc/<pid>/mem`, `/proc/<pid>/environ` and process tracing for the same user, without a second user inside the unit.

**Every worker has its own relay forwarder.** `systemd-socket-proxyd` limits connections per worker. A limit in the supervisor would act only after it has accepted the connection.

**The home is new for each process.** Content that a command left in the home stopped later workers of the same workspace. A private temporary directory removes the cause; session history is in control and is not affected.

## Alternatives considered

**Containers.** They give a comparable boundary and bring an image to build, scan and update, and a daemon whose socket amounts to root for the supervisor.

**The D-Bus interface of systemd.** It avoids one process per call and needs a client library. A start and a stop per worker do not justify it.

**Transient units from `systemd-run`.** The supervisor would need the right to create units, which is the right to run anything as root.

## Consequences

- The deployment needs Linux with systemd 255 or later, cgroup v2 and polkit.
- A machine has the paths and accounts that the package README lists. Drop-ins change limits without a change of the package.
- A configuration error ends the program without the text of the configuration, because the parser's own message quotes it.
- Measured in a disposable systemd 255 with real workers: a worker starts in 1 to 2.5 s; commands of one worker see no other volume, no network and no memory of the worker; processes that ignore SIGTERM are gone and confirmed in 5.2 s; a killed supervisor is back in about 1.5 s and a frozen one in about 30 s, both without a remaining worker; 12 of 12 cancellations during a start left no unit.
- CI covers the program, the `systemctl` calls and the polkit rule, not the isolation.
