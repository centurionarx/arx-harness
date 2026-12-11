# Agent Note: configuration rejects an empty maxBytes entry and pwsh startup read limits that are too small

Status: implemented

## Problem

Three configuration values loaded without error although the packages could not honor them ([issue #276](https://github.com/centurionarx/arx-harness/issues/276), [issue #282](https://github.com/centurionarx/arx-harness/issues/282)).

[agent-instructions](../../../../packages/context/agent-instructions/src/config.ts) removed `maxBytes` in favor of `userGlobalMaxBytes` and `projectMaxBytes`, and a configuration that still set it failed at load, as [the byte-limit note](2026-12-08-instruction-chains-have-separate-byte-limits.md) records. An empty `maxBytes:` YAML entry is `null`, and Schemastery resolves an absent or null property without calling its schema, so that entry loaded and was ignored. The package README said every configuration that still sets the key fails.

[terminal-bash](../../../../packages/terminal/terminal-bash/src/index.ts) decides pwsh startup readiness from the newest 20 retained lines cut to `maxReadBytes`, as [the pwsh startup note](2026-12-08-pwsh-startup-prompt-needs-a-marker-or-a-whole-line.md) records. The proof without a prompt marker must see the echoed setup source before the prompt literal, and the follow-up Enter must see the whole `PWSH_PROMPT_SETUP`. With `maxReadBytes` below about 98 bytes the tail cannot hold the echoed source, so the proof accepts the echoed literal as the shell's prompt, and the stalled echo never draws its Enter. The schema set no minimum. The retained line count has the same gap: with `scrollbackLines: 1` only the prompt line stays, the text before it is empty, and the proof without a marker accepts the echoed literal ([issue #282](https://github.com/centurionarx/arx-harness/issues/282)).

## Decision

- `agent-instructions` wraps its object schema in a Schemastery transform that rejects a resolved configuration holding the `maxBytes` key. The object resolver keeps a key that the input set to `null`, so the callback sees exactly the empty entry; it throws the same `$.maxBytes was removed; set userGlobalMaxBytes and projectMaxBytes instead`. The per-key schema stays first in the object, so a non-null value still fails before the required-key checks. The transform's string form is the inner object's, so a nesting union still lists `maxBytes?: never`.
- `terminal-bash` sets `z.number().min(MIN_MAX_READ_BYTES)` on `maxReadBytes`. [`pwsh-setup.ts`](../../../../packages/terminal/terminal-bash/src/pwsh-setup.ts) derives the value from the setup source: the larger of the UTF-8 length of `PWSH_PROMPT_SETUP` and the length of the source before the prompt literal plus a line break and the controlled prompt, 98 bytes today. The setup constants moved from `index.ts` into that module because `config.ts` needs them and `index.ts` imports `config.ts`. `scrollbackMaxBytes` needs no separate minimum, because `validateConfig` already rejects a `maxReadBytes` above it. `scrollbackLines` gets `min(MIN_SCROLLBACK_LINES)`, which equals `STARTUP_READ_LINES` (20), the line count of the startup read, so retention never drops a line that the read would return.
- Coverage: [agent-instructions.spec.ts](../../../../packages/context/agent-instructions/tests/agent-instructions.spec.ts) proves the rejection through the real Loader and Include; [config.spec.ts](../../../../packages/terminal/terminal-bash/tests/config.spec.ts) proves both load-time minimums and pins the 98 bytes and 20 lines that the documentation states; [index.spec.ts](../../../../packages/terminal/terminal-bash/tests/index.spec.ts) proves that startup keeps waiting at the byte minimum for an echo without row breaks and at the line minimum for an echo broken into every startup-read row when the read cap holds it, and that it accepts the echoed literal when the read cap cuts the echoed lead or retention drops a row of it, and that the stalled echo draws its Enter at the read minimum and not one byte below the setup source.

## Alternatives considered

**Document that an empty `maxBytes:` is ignored.** It costs no code, but it leaves a removed key loading silently, which is the misconfiguration the repository rule says fails loud.

**Change Schemastery so a null property reaches its schema.** It would change every plugin schema in the repository and add a vendored modification for one removed key.

**A fixed number for the read minimum.** It would stay correct only until the setup source changes; deriving it from the constant keeps the two in step.

**A two-line minimum for `scrollbackLines`.** It holds the source before the prompt literal and the prompt line only while no terminal row break falls inside that 90-character source; the sanitizer turns a lone carriage return into a line break, and `cols` has no minimum.

**Only document the read minimum.** The readiness guard would stay open to a configuration mistake.

## Consequences

- An empty `maxBytes:` entry without both replacement keys reports the first missing replacement key, not the removal message, because the object checks its required keys before the transform runs. The load still fails, and adding the keys then reports the removal.
- The transform resolves its inner object in strict mode, so the resolved `agent-instructions` configuration no longer carries keys that the schema does not declare. The plugin reads only declared keys.
- Both minimums apply to the bash dialect as well, because a schema cannot depend on `shellDialect`; 98 bytes and 20 lines are far below any useful setting.
- The byte minimum assumes no line break inside the echo and no whitespace after the prompt; each row break and each trailing whitespace byte takes room in the tail. The line minimum assumes the source before the prompt literal and the prompt line fit in the 20 lines of the startup read. The defaults of 256 KiB and 10,000 lines cover any echo that fits in those lines.
- The schema is the only enforcement point. `validateConfig` does not repeat the minimums, so code that constructs `BashTerminalBackend` with a hand-built `ResolvedConfig` owns that value.
