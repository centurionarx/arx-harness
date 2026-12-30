# Agent Note: A denied Windows sandbox grant names the command that fixes it

Status: implemented

## Problem

A `workspace-write` grant sets the capability ACE and the Low label on the workspace root. Setting the label needs WRITE_OWNER, which Modify access does not include and which ownership of the folder does not imply. In a folder where the account only inherits Modify, every command in the default mode therefore failed with `SetNamedSecurityInfoW failed (Win32 5)` and the names of the two missing rights. The error did not say what the user could do. The defect was observed with 1.0.183 on Windows Server 2025; giving the account Full control of the folder made commands work.

## Decision

When Windows denies the apply step of a grant, `grantWrite` in [acl.ts](../../../../packages/sandbox/sandbox-windows-acl/src/acl.ts) starts the error with the missing rights and ends it with `icacls "<folder>" /grant "<account>:(OI)(CI)F"`.

- The folder is the workspace itself. For a private temp directory it is the parent, because the provider removes the random directory after the failure. The parent is never suggested when it is a drive root.
- The rights are inheritable, because the grant changes the label of existing files and subfolders too.
- The text stays on one line, because the shell providers keep only the matched line when the standalone runner reports the error, and the command comes last. The cause comes first, because the conversation shows only the start of the error until the user expands it; the failed Win32 call follows it.
- Only access-denied errors carry the command. The grant still fails closed, and the capability mask, the label, and the token are unchanged.
- The error is English only. It is a tool result, and the Client shows tool results without translation.

## Alternatives considered

**Run at Medium integrity when the label is refused.** DELETE and FILE_DELETE_CHILD are not evaluated against the restricting SIDs, so a confined command could delete any file that the user may delete ([decision](2026-11-25-windows-acl-low-integrity-confines-deletion.md)).

**Let the sandbox give the account WRITE_OWNER itself.** The owner of a folder may always change its DACL, so this would work without an administrator when the account owns the folder. It is a lasting change to the user's own rights that nobody asked for, and it cannot work when another account owns the folder. It needs a separate decision with the user's consent.

**Suggest only WRITE_DAC and WRITE_OWNER instead of Full control.** This is enough only when the account already has Modify access. Full control also covers an account with less access, and it is the setting that was observed to work.

## Consequences

The user must run the command once per folder tree, and as administrator when another account owns the folder. The command does not help when something other than missing rights causes the refusal, such as a deny entry, and the error says so. Full control applies to every unconfined process of the account; the confined command still depends on the capability ACE, whose mask excludes WRITE_DAC and WRITE_OWNER.

## Testing

`acl-failure-paths.spec.ts` pins the complete text on every platform. A native Windows case in `grant.spec.ts` creates a folder that only inherits Modify, requires the refusal, runs the command exactly as printed, repeats the grant for a workspace and for a temp directory, and runs a confined command that changes an existing file. No runnable-example snapshot covers it, because the replayed scenarios must run on Linux and macOS, where this backend does not exist.
