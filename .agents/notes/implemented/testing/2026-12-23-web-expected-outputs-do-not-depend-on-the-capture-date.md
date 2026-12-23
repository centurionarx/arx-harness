# Agent Note: Web expected outputs do not depend on the capture date

Status: implemented

## Problem

The web client labels a message clock relative to the day it is read: a bare `HH:MM` for a message from today, `M/D HH:MM` for an earlier day of this year, and `Y-M-D HH:MM` for another year. The normalizer in [the web test scaffold](../../../../apps/web/tests/scaffold.ts) replaced only the clock, so a golden also recorded the distance between the message date and the capture date. That failed in two ways:

- **A run that crosses midnight.** A message recorded at 23:59 and captured at 00:00 gains its date. On 2026-12-23 at 00:00 UTC the `node 24 / snapshots and artifacts` job failed four cases whose only difference was `12/22 {{clock}}` instead of `{{clock}}`, and the reference order case of `reference-composer.e2e.ts` failed the same way in another pull request. A test file that starts in the first minute of a day fails too, because the scaffold dates seeded Sessions 60 seconds in the past.
- **A run in another year than the fixture.** The `seeded-history`, `message-actions` and `stats-paged-history` goldens hold `7/25 {{clock}}` from fixtures dated 2026-07-25. From 2027-01-01 the client shows `2026-7-25`, so every run would fail. `skill-tool-row` replaces `M/D` with its own token and would fail too, because that replacement does not match the form with a year.

Both failures were reproduced by shifting the clock of the test processes and of the browser. The product behavior is correct.

## Decision

`captureStableAria` passes the captured text through [`normalizeClockDates`](../../../../apps/web/tests/clock-dates.ts), which removes from a message clock only what the capture date adds:

- The label of the day of the run is removed once that day is over. Until then the label stays and fails the golden, because a dated message from today is a defect.
- A label from another year is reduced to `M/D`. The goldens keep the day of the fixture, and no committed golden changes. A label that names the current year stays and fails the golden, because the client omits that year.

The day of the run is the earliest date the run gives a message that has no recorded date: the instant the scaffold module loads, minus the age it gives seeded Sessions. Vitest evaluates that module once per test file, before the file seeds or records a message.

## Alternatives considered

**Replace the date together with the clock.** One expression would cover both cases, but the goldens would no longer show that an older message carries its date, or that a message from today does not.

**Fix the browser clock on the message date.** The Host stamps live messages with the real clock, and one run can record messages on both sides of midnight, so no single browser date fits. A frozen browser clock also stops the elapsed times that several cases wait for.

**Date the fixtures relative to the run.** It removes the year case only, and the recorded fixtures would stop being fixed points.

## Consequences

- After the year of a fixture ends, its golden does not show whether the client added the year. [The conversation package tests](../../../../packages/client/ui-conversation/tests/chat-branch-tails.client.spec.tsx) cover the three label forms.
- The rule reads the English labels. A Portuguese golden that shows a message clock needs its own forms.
- The day of the run is computed in the time zone of the test process. A page opened in another zone changes day at another instant, so a golden from such a page must not include a message clock.

## Verification

[`clock-dates.spec.ts`](../../../../apps/web/tests/clock-dates.spec.ts) covers midnight, the change of year, a label for the current day or with the current year, and older labels that end in the same digits as the day of the run.
