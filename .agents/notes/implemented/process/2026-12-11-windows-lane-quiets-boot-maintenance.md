# Agent Note: the native Windows lane quiets boot-time disk maintenance

Status: implemented

## Problem

`windows node 24 / native complete` failed on test timeouts outside each pull request's diff: [#266](https://github.com/centurionarx/arx-harness/issues/266) in `project-runner`, [#268](https://github.com/centurionarx/arx-harness/issues/268) and [#275](https://github.com/centurionarx/arx-harness/issues/275) in `isolated-project-runtime`, and a `subagent-codex` real-product case. Each failure named a different file, so fixing one file did not stop the next.

Per-file durations from 17 Windows runs and 8 Linux coverage runs on 2026-12-10 and 2026-12-11 showed that the failing files are not slow on their own. Their median duration on Windows matches Linux, which runs the same four coverage partitions and four workers. In 10 of the 17 Windows runs, every heavy file that ran during one window of one to three minutes slowed three to thirteen times at once across all four partitions, and the log had 35 to 87 seconds without output. A file whose 16 cases were all skipped took 92 seconds in such a window. The windows began six to eleven minutes after the job started. Linux had none.

A resource sampler on the hosted runner (four cores, 16 GiB) recorded one window nine minutes after boot. MpSigStub ran first and MsMpEng grew from 163 MB to 884 MB while it loaded new Defender definitions; then the Storage Service (`StorSvc`) was the busiest process. For about a minute the system disk queue stayed between 6 and 12 and CPU fell to 7 to 46 percent, with 11 GB of memory available. Defender real-time protection is already off on the image and `C:\` and `D:\` are excluded, so file scanning is not the cause. After the definitions were installed before the gates, MpSigStub and MsMpEng no longer appeared during them, and a shorter `StorSvc` window of about 25 seconds still slowed small files four to seven times.

## Decision

On the hosted runner, the `windows-native` job in [ci.yml](../../../../.github/workflows/ci.yml) runs a step before installing dependencies that installs the current Defender definitions with `MpCmdRun.exe -SignatureUpdate` and stops and disables `StorSvc`. Windows Update then has no definition package to install during the gates, and the Storage Service does not run its maintenance. The step has a five-minute limit, warns about each action that fails, and cannot fail the job, because a failure only restores the earlier timing. The update takes about 45 seconds.

The job also starts [windows-resource-sampler.ps1](../../../../scripts/windows-resource-sampler.ps1) before the gate inventory, and a step that runs after the gates whatever their result stops it and prints its samples: CPU, run queue, available and committed memory, paging, disk time and queue, the six busiest processes with the services of each `svchost`, and the running scheduled tasks whenever the disk queue reaches 4. A later timeout can then be checked against the machine state without another diagnostic run. Neither sampler step can fail the job.

The job-level `ARX_WINDOWS_POOL` value selects these steps. Under `ARX_CI_FAILOVER_WINDOWS=selfhosted` the job runs on the shared persistent machine of the in-house pool, where disabling a service would outlast the job and the sampler would measure every runner on the machine, so the three steps are skipped there.

## Alternatives considered

**Raise the timeouts of the failing cases.** A disk stall pauses every process, so any case whose budget is shorter than the stall still fails; the next failure moves to another file, as #266, #268, and #275 show.

**Reduce the coverage partitions or workers.** The stall is caused by processes outside the test run and happens with idle CPU, so fewer test processes would only lengthen the job.

**Disable Defender.** Real-time protection is already off. The cost is the installation of the definitions, which happens whether scanning is on or off.

**Stop Windows Update.** Installing the definitions first removes the package that Windows Update installed during the gates without changing the image's update services.

## Consequences

The job runs about 45 seconds longer before the gates. Timing-sensitive cases no longer share the disk with the definition installation and the Storage Service maintenance. The job log grows by one sample line about every six seconds of the gate inventory.

The step targets the two tasks the sampler observed. If another boot-time task saturates the disk, the printed samples name the process and the running scheduled tasks at that moment.
