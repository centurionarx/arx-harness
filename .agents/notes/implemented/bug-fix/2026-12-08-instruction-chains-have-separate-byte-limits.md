# Agent Note: Instruction chains have separate byte limits

Status: implemented

## Problem

The [workspace instruction loader](../feature/2026-06-24-workspace-context.md) rendered the user-global `$ARX_HOME/AGENTS.md` and the project chain under one required `maxBytes`. When the content exceeded that budget, the renderer dropped the broadest file first, and the user-global file is always the broadest. A project whose own chain filled the budget therefore removed the user's global instructions from the model context. The model received a budget notice that named the omitted path; the user received nothing.

## Decision

- [`Config`](../../../../packages/context/agent-instructions/src/config.ts) has two required limits. `userGlobalMaxBytes` bounds the user-global file. `projectMaxBytes` bounds the project chain and nested project instructions. Both apply to a rendered baseline and to a dynamic batch.
- A non-positive or non-finite limit disables its chain: its files are not read, rendered, or reconciled. The plugin injects nothing when both are disabled.
- The `maxBytes` key is removed. A configuration that still sets it, alone or beside the new keys, fails at load with `$.maxBytes was removed; set userGlobalMaxBytes and projectMaxBytes instead`. The schema lists the removed key first because object keys validate in order; the message would otherwise lose to the missing-key error of an unmigrated file. A bundle that nests the schema in a union, as [agent-spine-demo](../../../../packages/examples/agent-spine-demo/src/index.ts) does with `false | Config`, reports the union's field listing instead: it still fails at load, names both keys, and shows the removed key as `maxBytes?: never`.
- [`renderInstructionContext`](../../../../packages/context/agent-instructions/src/render.ts) renders both chains into one `<system-reminder>` frame:
  - A message with one chain is that chain rendered under its own limit.
  - With both, the project chain selects its files and pays for the frame and intro under `projectMaxBytes`. The user-global section, with its budget notice and separators, adds at most `userGlobalMaxBytes`; it is truncated to fit, or omitted when no content byte fits.
  - A project limit too small for a frame leaves the frame to the user-global file and contributes only the project budget notice, when that notice fits `projectMaxBytes`.
  - When neither limit can hold a frame, the project chain's frameless notice is the whole message.
- The rendered bytes never exceed the sum of the two limits. When every file fits, the text is byte-identical to the text under one shared budget.
- Each chain that loses content emits its own `Workspace instruction budget <limit> bytes: ...` notice when the notice fits that chain's limit. A user-global limit below about 70 bytes cannot hold its own omission notice, so the file is omitted without one.
- The repository's `cordis.yml` files set both limits to 65536.
- Evidence:
  - [agent-instructions.spec.ts](../../../../packages/context/agent-instructions/tests/agent-instructions.spec.ts) fails on the earlier source when the project chain alone fills the budget: the user-global file is listed in `omitted`. It also sweeps tiny, exact, and multibyte limits for the byte bound, and covers the removed key, each disabled chain, and a dynamic batch. [agent-core.spec.ts](../../../../packages/examples/agent-spine-demo/tests/agent-core.spec.ts) covers the removed key through the nesting bundle.
  - The keyless `agent-instructions-chain-limits` scenario in [acp-agent](../../../../examples/acp-agent/tests/acp.snapshot.ts) runs the assembled application with a user-global file and a project file larger than `projectMaxBytes`. The pinned transcript carries the complete user-global section beside the truncated project file.

## Alternatives considered

**Keep `maxBytes` as the project limit and add one required key.** The diff is the same size, because the new required key already forces an edit of every configuration. The kept name would still read as the bound of the whole message.

**Give the new limit a default equal to `maxBytes`.** An existing configuration would keep loading while its worst-case message doubled, although each deployment chose its budget explicitly. The load failure makes the operator choose the second number.

**Reverse the omission order under one budget.** Dropping project files before the user-global file moves the same defect to the other chain: a large user-global file would remove project instructions.

**Render each chain as its own frame.** The renderer could run twice without merging, but the replacement intro, `This complete workspace instruction baseline replaces all earlier workspace instruction baselines`, would appear in both frames, and the second could read as replacing the first. One frame also keeps the text unchanged for sessions where nothing is cut.

## Consequences

- A project chain can no longer displace the user-global file, and the reverse.
- The worst-case baseline or dynamic batch is the sum of the limits: 131072 bytes (128 KiB) with the shipped values, twice the earlier 65536, and it is reached only when both chains are full.
- An existing external configuration fails at load until it sets the two keys.
- The limits are part of `baselineIdentity`, so a session recorded under `maxBytes` receives one superseding baseline when it resumes.
- With both limits below about 350 bytes only the project notice is rendered, and the user-global file is listed as omitted without its own notice.
- Disabling a chain in the configuration of a resumed session stops reconciliation of that chain's scopes. A nested project instruction that is already visible stays visible without a removal notice, as the whole plugin did under a non-positive `maxBytes`.
- An empty `maxBytes:` entry, which YAML reads as `null`, fails at load as well; [the follow-up note](2026-12-11-config-rejects-empty-max-bytes-and-short-read-cap.md) records how the schema reaches it.
