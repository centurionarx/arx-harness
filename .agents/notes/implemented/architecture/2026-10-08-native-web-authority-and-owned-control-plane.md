# Agent Note: Native web authority and owned control-plane storage

Status: implemented

## Problem

An Internet-facing agent host needs account authorization and content isolation in addition to a browser-origin fence. An operator account must manage admission without obtaining project contents, while each USER needs durable history and multiple owned projects across devices. Restoring an older backup must not revive a blocked account, a consumed recovery link, a revoked grant, or deleted ownership. A shared process UID and path naming alone cannot establish those boundaries.

## Decision

Local operator composition and native web composition stay explicit and separate. Native requests use canonical serving origins, audience-specific HttpOnly cookies, an ephemeral CSRF verifier, and provider-issued immutable authority. The control gateway admits only the allowed USER protocol and never invokes shared-host interceptors or an operator fallback. A missing isolated supervisor leaves execution unavailable.

Administrative identity and owner content have separate indices. The authoritative session-event artifacts, replay consumption, SDK formats, JSONL/Zstandard checksums, sandbox policy, and timeouts are those of the local composition. The private content index can be rebuilt from authoritative owned logs and current ownership; it cannot establish ownership itself. Navigation DTOs contain opaque identifiers and names. A USER's explicit raw export preserves the original artifact, which can contain paths from that USER's volume.

The MASTER_ADMIN manages USER admission and a fixed operator-installed module catalog. The role does not read projects or history, execute tools, impersonate a USER, change an established USER password, or install arbitrary plugins or presets. Invitations establish the recipient's own password independently of account release. Initial MASTER provisioning is an explicit operator action; startup does not recreate deleted authority. Recovery links are single-use, expiring, and delivered through encrypted outbox state with a key outside database backups and worker mounts.

The authorization journal and current watermark live outside the database/content backup set. Journal records are durable before the SQLite FULL projection, and acknowledgement follows only after affected operations confirm quiescence. Restoration replays current revisions and tombstones and invalidates historical browser sessions and invitation/reset tokens. Missing or inconsistent authority closes access; a database transaction and a journal append are not a two-phase commit.

Native HTML renders from the original request through one request-renderer registration. Anonymous and administrative compositions contain only the neutral application graph. USER composition is a closed projection of current grants; an application composition provides owned project/history access even without execution permission. The browser confirms the authenticated state before factories are materialized, and a disposed boot cannot publish a late factory or response. The composition marker is a consistency view, never authorization. Native rendering does not run shared operator index injections or taps.

Three notes own the parts of this decision: [identity journal and deployment audience](2026-10-08-native-web-identity-journal-and-audience.md), [control history and isolated workers](2026-10-08-control-history-and-isolated-workers.md), and [application composition](2026-10-08-native-application-slots-and-boot-lifetime.md). This note owns their common boundary and the requirements for a public deployment. It extends the [browser trust decision](2026-07-28-api-browser-trust-boundary.md) without removing the local-origin policy, retains the [project session-directory layout](2026-07-24-project-session-directories.md), and retains [event-sourced history](2026-06-11-event-sourced-sessions.md). All three earlier records remain active because their independent local transport, collision, and event-ordering rationale still applies.

## Alternatives considered

**Browser-local authoritative storage.** It loses cross-device continuity and makes server admission and revocation unenforceable.

**A database containing every source file, Git object, build artifact, and event chunk.** It gives up the existing filesystem/tooling and replay contracts.

**A single same-UID host with owner labels.** Filesystem and process access stay outside the owner check.

**An implicit project superuser role for MASTER.** It conflicts with administrative-only access.

**A restored database revision as current authority.** It revives historical permissions and credentials.

**A public/admin shell with hidden project widgets.** It still materializes privileged factories; a neutral composition avoids that dependency.

## Consequences

The code and its disposable fixtures ship; a public deployment does not. These limits hold until separately authorized work supplies evidence for them:

- Worker isolation is the operator's: independently isolated worker VMs or UIDs, volumes, mounts, and network egress, plus a verified supervisor deployment. The disposable HTTP/subprocess fixtures prove protocol authorization and cancellation only ([isolated runtime limits](../../../../packages/host/isolated-project-runtime/README.md#known-limitations-and-deferred-work)).
- Canonical HTTPS origins, protected operator storage, and real email delivery are not exercised.
- Quotas, retention, restore objectives, and emergency access have no defined values ([browser limits](../../../../packages/client/ui-auth/README.md#known-limitations-and-deferred-work)).
- The [benchmark](../../../../examples/owned-project-storage/README.md#performance-fixture) meets its 500 ms list/open p95 limit and fails its 10% p95 regression limit for append, read-file, and write-file. A filesystem microbenchmark is not an equivalent end-to-end result.

A supervisor receipt is only as trustworthy as its independently verified process-tree control and isolation. A giant Zstandard frame requires decoding through its checksum even when the browser asks for a small prefix. Complete loss of current authority cannot be repaired by treating an older backup as current; access stays closed. A preview can still confuse the browser while metadata and cookies are protected, so previews retain opaque sandboxing without shell credentials. Publication, Git mutation, real provisioning, real email, data migration, and service activation are distinct actions that this decision does not authorize.
