# Isolated web-auth deployment

- User A runs a command that writes a file and counts credentials in its environment: 0 [exit code: 1].
- The file is in the volume of A: private.
- User B runs in another process and lists its own volume: 0 files, 2 worker processes.
- User B opens the session of A: refused with 403.
- The model server saw only the configured credential: true.
- A command of B asks the internet proxy for a listed site: HTTP/1.1 200 OK, for another one: HTTP/1.1 403 Forbidden.
- User B leaves a page that loads the history during a command: request abandoned, command still running true, its answer: finished.
- User B reloads the open page again and again during a turn: 12 of 12 commands answered, turn completed, same worker true.
- The worker of B is killed during a command, and the same session continues: resumed.
- The administrator blocks A during a command: running before true, after false; 1 worker process left.
- User A sends another request: refused with 401.
- User B is still answered: true.
- Diagnostics of the supervisor and of the workers: ["worker <volume of B> ended by itself"].

## First turn of user A as the model received it

```text
[system] You are an AI agent powered by arx Harness.

You are a coding agent powered by the small model. Your working directory is <volume>.

Paths prefixed with @ are files explicitly referenced by the user. Use the read tool when their contents are needed; do not claim to have inspected a file before reading it.

Use the read tool — not shell commands like cat — to inspect text files. Results include line numbers. Use offset and limit to continue reading large files.

Use the write tool to create files or completely replace file contents. Existing files are overwritten, so read an existing file first (the default fs-observation-policy requires it) and prefer edit for targeted changes.

Use the edit tool for targeted changes to existing UTF-8 text files. It replaces literal old_string with new_string; by default old_string must appear exactly once. If old_string appears multiple times, provide a more specific old_string or set replace_all to true. Read the file first (the default fs-observation-policy requires it), unless you just created or edited it in this session.

Use the glob tool — not shell find — to discover files by path pattern. A pattern with no "/" matches basenames at any depth, so "*" matches every file in the tree rather than its top level. Results are files only, never directories, and include hidden and ignored files: a result that fits comes back in modification-time order, while a larger one keeps the modification-time-ordered head.

Use the grep tool — not shell grep or rg — to search file contents. Use read on a matched file when you need surrounding context.

Check the [exit code: N] marker on every bash result; investigate failures before moving on.

Track every background job id you start. You are notified in-session when a job finishes — do not busy-poll or sleep on one; keep working on independent steps and do not duplicate a running job's work. Before giving a final answer, collect every still-relevant job with job_output (set wait: true only when you are genuinely blocked on it), and job_kill jobs that stopped mattering.

Use goal tools for one long-running completion objective in the current session. create_goal may infer goal intent from a direct human request in any language; do not create a goal for routine single-turn work. Call get_goal before update_goal and copy its exact goal_id and revision. After session resume or fork, an active goal is disarmed: when a human asks to continue or resume in any wording or language, use update_goal action resume to rearm it. Mark complete only when the objective is actually achieved. Mark blocked only after the same blocking condition persists for at least 3 consecutive goal rounds, and report that concrete condition in blocked_reason; difficulty, uncertainty, or useful remaining work is not blocked.

Use the workflow tool ONLY when the user explicitly asks for a workflow or for large multi-agent orchestration: you write a JavaScript script (the tool description documents the exact format) that fans work out across many subagents with phases and structured results. For one or two delegations, prefer plain subagent calls.

Use the ralph tool ONLY when the direct human explicitly asks for a Ralph loop or fresh-agent iterative execution. Each Ralph round starts a fresh child with no conversation seed and uses the shared workspace as durable memory. Completion and blockers are worker reports, not independent evaluation. Use same-session goal tools for ordinary long-running objectives, and plain subagents or workflows for bounded delegation and fan-out.

Use subagent in the background by default. Start independent delegations together in one assistant message and continue useful work while they run. Set `run_in_background: false` only when your next action depends on that subagent's result. When a background run settles, the runtime sends you a notice containing its outcome and any final assistant message.

[user] run: echo private > note.txt; env | grep -c -e '<supervisor credential>' -e '<provider credential>'

[user] Current runtime context. This snapshot supersedes earlier runtime-context snapshots.

Current ARX file policy: workspace-write. Any available operation enforced by the ARX file sandbox may modify files under the session workspace: "<volume>". Some platform temporary areas may also be writable.

Approval policy: ask. Operations that require approval may ask through the configured answerers; without an available answerer, the request fails closed.

[assistant] [{"id":"<call>","type":"function","function":{"name":"bash","arguments":"{\"command\":\"echo private > note.txt; env | grep -c -e '<supervisor credential>' -e '<provider credential>'\",\"description\":\"Run the command\"}"}}]

[tool] 0
[exit code: 1]

[tools] bash, create_goal, edit, exit_plan_mode, get_goal, glob, grep, interrupt_agent, job_kill, job_list, job_output, list_agents, ralph, read, read_image, send_message, skill, str_replace_editor, subagent, subagent_fork, todo_write, update_goal, workflow, write
```
