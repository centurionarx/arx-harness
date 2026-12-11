# Agent Note: configuration rejects an empty maxBytes entry and a read cap too short for pwsh startup

Status: implemented

## Problem

Two configuration values loaded without error although the packages could not honor them ([issue #276](https://github.com/centurionarx/arx-harness/issues/276)).

[agent-instructions](../../../../packages/context/agent-instructions/src/config.ts) removed `maxBytes` in favor of `userGlobalMaxBytes` and `projectMaxBytes`, and a configuration that still set it failed at load, as [the byte-limit note](2026-12-08-instruction-chains-have-separate-byte-limits.md) records. An empty `maxBytes:` YAML entry is `null`, and Schemastery resolves an absent or null property without calling its schema, so that entry loaded and was ignored. The package README said every configuration that still sets the key fails.

[terminal-bash](../../../../packages/terminal/terminal-bash/src/index.ts) decides pwsh startup readiness from the newest 20 retained lines cut to `maxReadBytes`, as [the pwsh startup note](2026-12-08-pwsh-startup-prompt-needs-a-marker-or-a-whole-line.md) records. The proof without a prompt marker must see the echoed setup source before the prompt literal, and the follow-up Enter must see the whole `PWSH_PROMPT_SETUP`. With `maxReadBytes` below about 98 bytes the tail cannot hold the echoed source, so the proof accepts the echoed literal as the shell's prompt, and the stalled echo never draws its Enter. The schema set no minimum.

## Decision

- `agent-instructions` wraps its object schema in a Schemastery transform that rejects a resolved configuration holding the `maxBytes` key. The object resolver keeps a key that the input set to `null`, so the callback sees exactly the empty entry; it throws the same `$.maxBytes was removed; set userGlobalMaxBytes and projectMaxBytes instead`. The per-key schema stays first in the object, so a non-null value still fails before the required-key checks. The transform's string form is the inner object's, so a nesting union still lists `maxBytes?: never`.
- `terminal-bash` sets `z.number().min(MIN_MAX_READ_BYTES)` on `maxReadBytes`. [`pwsh-setup.ts`](../../../../packages/terminal/terminal-bash/src/pwsh-setup.ts) derives the value from the setup source: the larger of the UTF-8 length of `PWSH_PROMPT_SETUP` and the length of the source before the prompt literal plus a line break and the controlled prompt, 98 bytes today. The setup constants moved from `index.ts` into that module because `config.ts` needs them and `index.ts` imports `config.ts`. `scrollbackMaxBytes` needs no separate minimum, because `validateConfig` already rejects a `maxReadBytes` above it.
- Coverage: [agent-instructions.spec.ts](../../../../packages/context/agent-instructions/tests/agent-instructions.spec.ts) loads a `cordis.yml` with an empty `maxBytes:` entry through the real Loader and Include and expects the load to reject with the removal message; that case and the schema case beside both replacement keys fail on the earlier source. [config.spec.ts](../../../../packages/terminal/terminal-bash/tests/config.spec.ts) rejects 64 and the minimum minus one and accepts the minimum and the default; [session.spec.ts](../../../../packages/terminal/terminal-bash/tests/session.spec.ts) shows that a startup read at the minimum returns the stalled echo and the whole-line proof text whole, and that one byte less cuts them.

## Alternatives considered

**Document that an empty `maxBytes:` is ignored.** It costs no code, but it leaves a removed key loading silently, which is the misconfiguration the repository rule says fails loud.

**Change Schemastery so a null property reaches its schema.** It would change every plugin schema in the repository and add a vendored modification for one removed key.

**A fixed number for the read minimum.** It would stay correct only until the setup source changes; deriving it from the constant keeps the two in step.

**Only document the read minimum.** The readiness guard would stay open to a configuration mistake.

## Consequences

- An empty `maxBytes:` entry without both replacement keys reports the first missing replacement key, not the removal message, because the object checks its required keys before the transform runs. The load still fails, and adding the keys then reports the removal.
- The transform resolves its inner object in strict mode, so the resolved `agent-instructions` configuration no longer carries keys that the schema does not declare. The plugin reads only declared keys.
- The read minimum applies to the bash dialect as well, because a schema cannot depend on `shellDialect`; 98 bytes is far below any useful read size.
- The minimum assumes an echo without a line break inside it. An echo wrapped by the terminal adds one byte per break, and the startup read also stops at 20 lines; the default of 256 KiB covers any wrapped echo that fits in those lines.
