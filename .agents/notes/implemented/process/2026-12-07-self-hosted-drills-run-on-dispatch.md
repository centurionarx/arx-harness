# Agent Note: the self-hosted standby drills run only when dispatched

Status: implemented

## Problem

`ci-master.yml` ran the two self-hosted standby drills, `serial-linux-selfhosted` and `serial-windows`, on every master push. Since at least 2026-11-30 neither self-hosted runner has been online, so each master push run waited up to 24 hours for a runner that did not appear and ended cancelled. The "CI master" run of every merge therefore reported cancelled, which hid the result of the job that does run on push, `wine-apt-cache`, and gave no readiness evidence for either pool.

## Decision

Both drills run only on `workflow_dispatch`, through two new values of the existing `suite` input: `self-hosted-linux-drill` and `self-hosted-windows-drill`, gated the same way as the runner benchmarks. They are two values rather than one because the two pools are independent machines: a responder checking the Linux pool before setting `ARX_CI_FAILOVER_LINUX` should not queue a Windows job on a runner that may be offline, and the reverse. Both conditions also require `github.ref == 'refs/heads/master'`, so a drill runs only when dispatched from master, which drills the master workflow definition as the push trigger used to. The ref condition prevents an accidental dispatch from another branch. It is not a security barrier, because a `workflow_dispatch` runs the workflow file of the chosen branch, which can change the condition; the runner groups admit every workflow of this repository, and the boundary against untrusted code is repository membership, as [the failover runbook's trust boundary](2026-07-26-ci-failover-runbook.md#trust-boundary) states.

The workflow-level concurrency group now includes the dispatched suite (`push` for a master push), and `cancel-in-progress` stays `${{ github.event_name != 'push' }}`. A re-dispatch replaces a stale run of the same suite; a benchmark dispatch no longer cancels a drill in progress, and a master push no longer waits behind a drill that can run for hours. The failover switches, runner labels, and drill steps are unchanged; [the failover runbook](2026-07-26-ci-failover-runbook.md) states the current cadence.

## Alternatives considered

- **One `self-hosted-drill` value for both pools.** A dispatch would hold a queued job on whichever runner is offline for up to 24 hours, which is the failure this change removes.
- **Keep the push trigger and shorten the queue wait.** GitHub has no per-job queue timeout; `timeout-minutes` starts only after a runner picks the job up.
- **Remove the drills.** The failover runbook needs a way to prove a pool before switching to it, and the jobs keep that path.
- **Keep the shared concurrency group.** A drill that runs for hours would hold the push seeder pending, and a benchmark dispatch would cancel the drill.

## Consequences

Pool readiness is no longer re-proven automatically; a responder dispatches the drill before or during a failover. A master push run now contains only `wine-apt-cache`, so its result reflects that job. [ci-workflow.spec.ts](../../../../scripts/ci-workflow.spec.ts) pins the drills' dispatch and ref conditions, the per-suite concurrency group, and the push-reachable set, which is now `wine-apt-cache` alone.
