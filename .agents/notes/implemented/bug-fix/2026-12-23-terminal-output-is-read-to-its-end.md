# Agent Note: Terminal output is read to its end

Status: implemented

## Problem

On Linux with Node 22, a persistent `bash` command that printed a lot and then ran `exit` sometimes lost the end of its output. `seq 1 6000; exit 4` lost it in 3 of 30 runs and `seq 1 12000; exit 4` in 6 of 30.

The loss happens below arx. A script with only `node-pty` loses output in about 1 of 10 runs, and in every run when the data handler blocks for 5 ms per chunk. Reading the terminal descriptor when the socket reports its end finds bytes in every run that lost output and in no other run.

When the last process closes the terminal, the kernel reports a hangup while it still holds output. libuv before 1.52 treats a hangup after a read that did not fill its buffer as the end of the stream. Its buffer is 64 KiB and one terminal read returns at most 4,095 bytes, so every terminal read meets that condition and the remaining output is dropped. All Node 22 and Node 25 releases so far and Node 24.0 to 24.15 have such a libuv; Node 24.16 and later and Node 26 have 1.52.1, which waits until nothing is left to read, and lost no output in the same script.

## Decision

`arx-subprocess-local` wraps the `push` method of the `node-pty` socket. When libuv reports the end, it first reads the descriptor until the kernel reports the end of the terminal, and pushes that output through the same decoder, because reads can split a character. It stops after about 64 KiB, because a process can open the terminal again after the hangup and keep writing. Windows terminals use another transport and are unchanged.

## Alternatives considered

**Require a Node release with libuv 1.52.** The engines range supports Node 22 and Node 25, and no release of either has it.

**Patch `node-pty` in the workspace.** The repository already patches it, but a pnpm patch does not reach users who install the published packages.

**Upgrade `node-pty`.** Version 1.2.0-beta.19, the newest, has the same code.

**Read the descriptor in an `end` listener.** The decoder has already replaced a split character by then.

**Raise the 200 ms after which `node-pty` destroys the socket.** That timer did not fire in any run that lost output.

## Consequences

On Node 22.24, both commands then kept their whole output in 30 of 30 runs. The wrapper uses `fd` and `_socket`, which the `node-pty` types omit; the dependency version is exact. On an affected Node release, the test on a real terminal fails if an upgrade changes them; on other releases, only a missing `_socket` fails. At most 21 KB were left in the measured runs, so the limit does not cut ordinary output. Remove the wrapper when every supported Node release has libuv 1.52.
