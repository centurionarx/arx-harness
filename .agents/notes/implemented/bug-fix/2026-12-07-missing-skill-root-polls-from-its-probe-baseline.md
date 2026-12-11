# Agent Note: A missing skill root polls from its probe baseline

Status: implemented

## Problem

The `node 24 / coverage` lane failed the `skill-filesystem` case that refreshes additions with `timed out waiting for watcher state`: the first skill written under a `.agents/skills` root that did not exist yet never reached the catalog.

When a configured root is absent, [the provider](../../../../packages/skill/skill-filesystem/src/index.ts) observes the next missing path segment of its nearest existing ancestor. That observation used `fs.watchFile`, which reads its baseline with an asynchronous `stat` on the libuv thread pool and calls the listener only when a later `stat` differs from that baseline. The provider's final mode probe and the catalog read run on other pool threads, so `list()` can resolve before the baseline exists. A segment created in that window is already part of the baseline, no listener call follows, and the `SkillRegistry` keeps serving its cached empty catalog until an unrelated change. The HMR config watcher has the same ordering defect: Chokidar's `ready` event can precede the first `fs.watchFile` baseline.

Measured on Linux with Node 22: a `mkdir` right after `fs.watchFile` produced no listener call in 30 of 40 trials; the provider's window (`watchFile`, a probe `stat`, then `mkdir`) lost 1 of 200 at rest; and the real provider with `fs.watchFile` started 50 ms late, as a starved pool thread starts it, lost the first skill written after `list()` deterministically.

## Decision

The ancestor observation polls the next segment itself with `fs.stat` every `watchPollIntervalMs`. Its baseline is the probe that selected ancestor observation, which found the segment absent, so the first poll that finds the segment present is a transition whatever the pool's timing. Each poll classifies the segment as absent, directory, other, or unreadable, and a change of class calls the existing ancestor handler, which re-resolves the mode and advances observation when the segment became a directory. One `stat` per segment per interval matches the cost of `fs.watchFile`.

## Alternatives considered

- **Await the first `fs.watchFile` listener call before the final probe.** Node calls the listener once when the first poll finds the path absent, but makes no call when the path already exists, so the wait needs a second detector for exactly the case it must catch.
- **Native `fs.watch` on the ancestor.** Registration is synchronous, but the [package README](../../../../packages/skill/skill-filesystem/README.md) keeps missing-root observation on polling for reliable creation detection across IDE, Git, and shell workflows.
- **Raise the test's 5-second wait.** The lost creation never arrives, so no deadline fixes it.

## Consequences

The watcher spec observes ancestor polls through `node:fs` `stat` and can hold or fail one poll. A root written while the first poll is held is observed; an overlapping tick is skipped; an unreadable segment counts as a change. Per-file coverage of the package is 100%. A poll that settles after its handle closed is discarded, including when a rewatch replaced the handle while the poll was held. A reproduction that starts `fs.watchFile` 50 ms late loses the creation with that primitive and passes with the provider's own poll.

The same lost-baseline defect reached the HMR config watcher ([#207](https://github.com/centurionarx/arx-harness/issues/207)); [#208](https://github.com/centurionarx/arx-harness/pull/208) fixed it in 1.0.104 and its [note](2026-12-03-hmr-exact-config-poll.md) holds the decision, so nothing about HMR remains open here.

A file at the next segment, rather than a directory, changes class once and leaves the mode unchanged, so it causes no invalidation, as before.
