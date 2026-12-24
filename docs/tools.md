# MCP tools

`tools/list` returns the input schemas. Tool names are literal dotted strings. Each call acts as the person bound to the bearer, never the owner or the session’s agent. A listing is not a grant. Roam checks permissions again when you act.

Each person can start 20 calls per second, burst 120, shared across `tools/call` and `events/*`. Rate-limited calls never start or enter the activity log. Slow down; don’t replay a batch. Tool discovery and webhook deliveries don’t count.

Invalid arguments point to the schema field (for example `/location/kind`), or its parent for an unknown field. No caller-supplied key or value is quoted. Follow the exact schema in `tools/list`.

**Upgrading from 0.2 source?** Refresh discovery. All dotted names remain. Select the input fields shown below rather than passing entire result objects. For the last published underscore names, [migrate from 0.1](#migrate-from-01). No old name is an alias. [MCP Events](events.md) keeps the same event name.

## Read Pi Roam’s own docs

| Tool | Purpose |
| --- | --- |
| `roam.docs.list` | Discover installed guides and references by ID, title, summary and approximate token count. `prefix` filters the plugin list. |
| `roam.docs.read` | Read Markdown by `doc` ID. For longer docs, use `outline: true`, then pass a heading key or unique exact heading as `section`. |

Start with `pi:pi-roam`. For example, these arguments to `roam.docs.read` explain roles:

```json
{ "doc": "pi:pi-roam", "section": "Roles" }
```

`pi.sessions` is the built-in plugin’s README; `pi:sessions` is a reference. References marked `whole: false` require a section. Get the headings with `{ "doc": "pi:sessions", "outline": true }`. Pass `page` for subsequent outline pages. Text starts at `part: 1`; concatenate through `parts` in order (at most 30,000 characters per part).

For this tool reference, read `purplemyst.mcp:tools`. The catalog includes Pi Roam’s shipped docs, built-in plugins and this plugin, not other local plugins, paths or control state. Examples in the guides may refer to worker-only tools. Use `tools/list` for the MCP calls available to you.

## Find your place

| Tool | Purpose |
| --- | --- |
| `roam.person.self` | Verify your stable person ID and current display name. |
| `roam.workspace.list` | Find live projects and other containers with roles and paths. Global first. |
| `roam.workspace.inspect` | Read parent, privacy, permissions, creatable kinds and readable session defaults at `workspace`. No worker. |
| `roam.session.list` | Find live sessions, recent first. `workspace` scopes to a subtree. |
| `roam.session.inspect` | Read parent, main key, model, location, active and archived subagents, run status, failure detail and permissions. No worker. |
| `roam.thing.list` | List visible things, their home IDs and permissions here. Pass `inherited: true` to include ancestors. |
| `roam.person.list` | Find visible named people, roles, owner status and temporary elevation in a workspace. Does not enumerate group members or imply Question eligibility. |

Start with `roam.workspace.list({})`. Keep the actual IDs, not titles. A session is also a workspace: use its `session` ID as `workspace` for operations **on** that place. Its `workspace` field in a session listing is the **parent**. `conversation` is a key within one session, not a session ID.

For example, `roam.session.list` arguments:

```json
{ "query": "android", "limit": 3 }
```

Lists with `offset` accept `next_offset` from a prior page with the same filters. New entries can shift pages. `attention` is session activity, not your inbox.

`workspace.inspect` reports native `can` ticks **here**. Move applies to children. Moving this place also requires permissions at both parents. Check `makes` for the specific kind. `defaults` identifies the supplying workspace and the `model`, `location` and `shared` values for new sessions. It is null if absent or unreadable and omitted on sessions; use `session.inspect` for actual session settings.

`session.inspect` reports `idle`, `working` (native busy), `failed` or `stopped`. `detail` is a short failure diagnostic, not a full log. `subagents` and `archived_subagents` include conversation, model, location, fork status, run details and last activity. Treat diagnostics and transcript text as sensitive data.

## Choose a model before the first turn

| Tool | Purpose |
| --- | --- |
| `roam.model.list` | List offered chat models and exact provider/model IDs at `workspace`. Filter by `query` or `reasoning` (true or false) before `limit` and `offset`. |
| `roam.project.create` | Create a project in an existing absolute `folder`. Optional `machine` (default This device), `model`, `private`. Returns `workspace`. |
| `roam.session.create` | Create an empty session. Optional `model`, `location`, `shared`. Returns `session` and `conversation` (null if main not yet visible). |
| `roam.session.configure` | Set the inspected main’s model **or** working location and the corresponding session default. No prompt. |

1. List models at the **parent** for a new session or project (`agents: "new"`). Use the **session ID** as `workspace` for an existing session (`agents: "own"`). Choose exact `provider` and `model` IDs, not display names. `partial: true` means some offers could not be resolved. `total` counts matching readable rows. Costs are per million tokens; `context_window` is in tokens. The catalog can refresh; it does not guarantee a working login or a specific thinking level.
2. Create with the intended choice. These are sample arguments to `roam.session.create`; replace IDs and include the required `thinking` level from `thinking_levels`.

```json
{
  "workspace": "PROJECT_ID",
  "name": "Recovery",
  "model": { "provider": "PROVIDER_ID", "model": "MODEL_ID", "thinking": "max" },
  "shared": false
}
```

3. A ready `conversation` and `session` can go straight into a guarded send. If the key is null or you need to verify settings, call `roam.session.inspect` with just `session`. Creation and configuration do not start a turn. Inspect shows **desired** choices, not proof of inference or effective thinking.

Omitted choices inherit native defaults. `model: null` selects no model. `shared: false` makes the session private, not invisible to Admins above. A private project is not a session sharing default. Make requires the offered kind and access to the parent; requested machines require Use. An explicit unavailable model is refused, not silently replaced. A lost create receipt is **not** safe to replay. List and reconcile first.

For session creation, `location` is `{ "kind": "folder", "location": { "machine": "ID", "folder": "/work" } }` or `{ "kind": "scratch", "machine": "ID" }`. `null` requests scratch on This device if available. To find machines use `roam.thing.list` with `kind: "pi.environments.machine"` and `inherited: true` to include machines from Global.

On an existing session, change one setting per call (there is no atomic two-setting write). Pass the `conversation` from inspect. For instance, `roam.session.configure` arguments:

```json
{
  "session": "SESSION_ID",
  "conversation": "1",
  "location": { "machine": "MACHINE_ID", "folder": "/work" }
}
```

Here `location: null` **clears** the location. A new folder requires machine Use and Work for the session’s agents. To switch models instead, replace `location` with `model` as above. Configure is required. A stale main is rejected before the write; if main changes concurrently, the write can affect the old conversation without changing the new default. Inspect again before sending.

## Archive, restore and move

| Tool | Purpose |
| --- | --- |
| `roam.workspace.rename` | Rename a live non-root `workspace` (including a session) for everyone. |
| `roam.workspace.archived` | List archived places under `workspace`, newest first. Pass `next` as `after` for the next 50. Narrow the scope if `truncated`. |
| `roam.workspace.archive` | Archive the target and its live subtree. Freezes work and closes requests. |
| `roam.workspace.restore` | Restore a place and what was archived with it. Work can resume. Closed requests stay closed. |
| `roam.workspace.preview_move` | Read potential losses of access, inherited things, group uses and choices. No change or lock. |
| `roam.workspace.move` | Move a live subtree, keeping IDs and history. Returns counts of removed group roles and invites. |

Archived places cannot be read as live. The archive listing returns visible restore roots with live parents. Restore an ancestor first if necessary. A visible row does not grant Move. For archive and restore, pass the target ID and its current parent (`parent` from the row). Both need Move on the parent. Restore rechecks the direct parent just before calling Roam. This is not a lock: coordinate with other people who could restore, move and rearchive the same place.

```json
{ "workspace": "SESSION_ID", "expected_parent": "OLD_PROJECT_ID" }
```

To move the **whole session**, not one conversation or its working folder, add `to`. Preview first; if people lose access or settings become unavailable, explain what would change and check with the user before moving. Both calls take the same arguments:

```json
{
  "workspace": "SESSION_ID",
  "expected_parent": "OLD_PROJECT_ID",
  "to": "NEW_PROJECT_ID"
}
```

Requires Move at both parents and Share on the moved place. Roam decides at commit. Changing inheritance can invalidate a model or location without rewriting it. A preview is not a reservation. The report caps each list at 50. Check `truncated`, `unseen_things` and `unseen_parties` before concluding nothing will be lost. Do not retry an uncertain archive, restore or move blindly. Check the live and archived views first.

## Read, search and send

| Tool | Purpose |
| --- | --- |
| `roam.conversation.search` | Search indexed messages across readable live sessions without opening workers. Supply `query` and optional `limit`. |
| `roam.conversation.read` | Page through committed messages and final answers with native senders. Defaults to the newest page on main. |
| `roam.conversation.send` | Post as yourself. Queue a prompt (default), steer the next step or post to people. |
| `roam.conversation.stop` | Stop the main run current on arrival. Returns queued drafts to their senders. Never replay. |
| `roam.conversation.compact` | Ask Roam to summarize earlier context. Requires Configure, `session` and inspected `conversation`. Optional `instructions`. Not a reset. |

Choose a search hit by `session_name`, ancestor `path`, message `role` and `message_at`. Pass **only these three fields** to `roam.conversation.read`:

```json
{ "session": "SESSION_ID", "conversation": "1", "entry": "42" }
```

A jump requires the conversation and excludes `cursor`. The native index can lag or match intermediate text. No snippets, private reasoning or raw tool traces are returned. Human chat is not indexed. A filtered hit or gap can yield `not_displayed: true`; within the known history, follow `cursor` forward or `older` backward when present. A target past the current head supplies neither.

Alongside `message` and `answer`, look for `[image]` in user text, `request`, `reply` and `request_status` markers with an ID (read separately through `roam.request.read`), `compaction` and `reset` boundaries, `aborted` and `error` with optional bounded `error_message`. An answer stopped by a length limit has `truncated: true`. Markers need not have a timestamp.

For normal reads, save `cursor` for changes. For earlier history, pass `older` as the cursor. Keep the same session and conversation; follow `more` even on an empty visible page. Limits count native entries including omitted activity. Opening a transcript or subscribing can wake a worker and resume existing work. Read another accessible conversation by its key; send, stop and compact target main.

To post a note to people, pass these arguments to `roam.conversation.send`:

```json
{
  "session": "SESSION_ID",
  "conversation": "1",
  "mode": "chat",
  "text": "I’ll test it.",
  "request_id": "note-01"
}
```

`chat` adds no new agent prompt, but is not secret from the agent or a guarantee against resuming work. `queue` and `steer` can start paid work. Pass the current `conversation` to send and stop to reject a changed main.

Use a fresh `request_id` (1–191 characters, no outer whitespace). Retry **only identical arguments** with the same person, key and explicit conversation. All modes share one native key. `accepted: true` refers to that **key**, not the text, requested `mode` or completion. `delivery: "new_or_duplicate"` means Roam did not distinguish insertion from replay. In 1.11, chat after a queued key can silently reuse the original submission; the reverse can be refused. Never switch modes or mint a new key to retry. Check the transcript if uncertain.

Compaction can spend tokens. It waits for the task; a busy run can apply the summary later. `task_finished` does not prove a summary was applied (Stop may have canceled it). A timeout does not imply cancellation. Do not retry blindly.

## Handle Questions

| Tool | Purpose |
| --- | --- |
| `roam.request.list` | Inbox: `waiting` (default), `open` or `history`. Includes Questions and exact choices. Pass `next` as `after` in the same section. |
| `roam.request.read` | See eligibility, permitted tally, replies and outcome for one `request`. |
| `roam.request.ask` | Raise a native Question to explicit person IDs from `roam.person.list`. |
| `roam.request.answer` | Answer an eligible Question with `text`. Supply the exact choice when offered. |
| `roam.request.decline` | Decline an eligible Question with an optional reason. |
| `roam.request.withdraw` | Close your own open Question by `request`. Requires `can_withdraw`; check `status` in case a reply won the race. |

Example `roam.request.ask` arguments (2–10 distinct choices; omit `choices` for free text):

```json
{
  "workspace": "PROJECT_ID",
  "to": ["PERSON_ID"],
  "question": "Which branch should I test?",
  "choices": ["main", "release"],
  "why": "Only one test machine is available.",
  "request_id": "branch-01"
}
```

Use a fresh key (up to 191 characters, no outer whitespace) and retry an identical ask only. Reuse depends on Roam retaining the receipt. An owner with only implicit access may have to be asked separately from regular participants. Owner status alone cannot tell you this; Roam decides when you ask.

Reply with non-blank text only when `can_answer` is true. The first reply can settle the Question and resume its agent. `eligible`, `answered`, `declined`, `your_answer`, `you_declined`, `answers`, `outcome_answers` and decline attribution reflect the native reader’s view. Omitted values need not mean zero. Other forms, including elevations, remain read-only.

## Review changes without starting a worker

Call `roam.vcs.read` with a `session` and one `view`:

| View | Input and result |
| --- | --- |
| `stack` | Current main location → repository, branch, newest-first revisions and inclusive `range` (null if empty), or `kind: "none"`. |
| `files` | Pass `range`; returns changed `files` and grouped `folders`. Pass `folder` to expand a group. |
| `patch` | Pass `range`, repository-relative `path` and `previous` if present on the file. `full: true` requests full context. |
| `comments` | Published threads across the session, oldest first. Replies have `thread`. No drafts. Quotes and bodies can be clipped (`quote_cut`, `body_cut`). |

For example, after `{"session":"SESSION_ID","view":"stack"}`, use its range for `files`, then select a file:

```json
{
  "session": "SESSION_ID", "view": "patch",
  "range": { "from": "OLDEST_ID", "to": "NEWEST_ID" },
  "path": "src/main.ts"
}
```

Use the same revision ID twice for a single change. Page with `next_offset` as `offset`; `limit` counts rows (25 by default, max 50), or code points in a patch (8,192 by default, max 16,384). Each page reads afresh. `cut` means the backend truncated the result, regardless of pagination.

Comments require session presence, not machine access. Repository views use main’s readable location and a native backend such as `pi.git`. Machine Read suffices only when both the folder and repository root are inside the session’s allowed folders; otherwise Use is required. No shell fallback.

## Files and commands

| Tool | Purpose |
| --- | --- |
| `roam.file.list` | Browse a folder through Roam Files, starting at the main working directory. |
| `roam.file.search` | Search paths by `query` below optional `path`. Up to 20 ranked relative hits, not file contents. Optional `only: "folders"`. |
| `roam.file.read` | Read a UTF-8 file up to 1 MiB. Offsets and limits count Unicode code points. |
| `roam.shell.exec` | Run an unsandboxed command in a fresh noninteractive shell with a minimal environment. |

Use the hit’s path relative to the returned search folder. `partial` means the native search may have missed results. Machine Read is scoped to allowed folders and uploads. Machine Use can reach outside the project. Commands need both Editor in the session and machine Use. The shell gets the machine home, not the server environment or your login PATH. Use absolute paths or explicitly configure the toolchain on that machine. Pass the `location` from inspect as `expected_location`. Check `exit_code`, `timed_out` and `omitted_bytes`: a returned call can still mean a failed command. Only the last 16 KiB are returned.

## Markdown documents

| Tool | Purpose |
| --- | --- |
| `roam.document.create` | Create live Markdown in a `workspace` or session. |
| `roam.document.read` | Page through Markdown. Offsets and limits count Unicode code points. |
| `roam.document.edit` | Apply ordered replacements atomically. Each old string must match exactly once. |
| `roam.document.write` | Replace all Markdown. Prefer edits on shared documents. |

Find documents with `roam.thing.list` using `kind: "pi.markdown-documents.document"` and optionally `inherited: true`. Use the `thing` ID as `document`. For inherited access, also pass the **viewing** `workspace` to `roam.document.read`, `edit` or `write`, not the home ID in the listing. Documents have a 2 MiB UTF-8 limit. Re-read before editing if someone else may have changed the text.

## Migrate from 0.1

Refresh the client’s catalog and update tool names in prompts, allowlists and automations. Reconnect if the previous definitions are still visible. No new identity or bearer is needed. The event name remains `roam.session.updated`. Do not replay old calls to migrate them.

| Old name | New name |
| --- | --- |
| `roam_whoami` | `roam.person.self` |
| `roam_workspaces` | `roam.workspace.list` |
| `roam_sessions` | `roam.session.list` |
| `roam_inspect` | `roam.session.inspect` |
| `roam_create` | `roam.session.create` |
| `roam_create_project` | `roam.project.create` |
| `roam_rename` | `roam.workspace.rename` |
| `roam_read` | `roam.conversation.read` |
| `roam_send` | `roam.conversation.send` |
| `roam_stop` | `roam.conversation.stop` |
| `roam_inbox` | `roam.request.list` |
| `roam_request` | `roam.request.read` |
| `roam_answer` | `roam.request.answer` |
| `roam_decline` | `roam.request.decline` |
| `roam_exec` | `roam.shell.exec` |
| `roam_files` | `roam.file.list` |
| `roam_read_file` | `roam.file.read` |
| `roam_things` | `roam.thing.list` |
| `roam_create_document` | `roam.document.create` |
| `roam_read_document` | `roam.document.read` |
| `roam_edit_document` | `roam.document.edit` |
| `roam_write_document` | `roam.document.write` |

For `roam.workspace.rename`, pass a `workspace` ID instead of `session`; a session’s own ID is valid. Send keys now fit Roam’s 200-character limit **including** the nine-character server prefix. Clients that use tool annotations may now prompt before opening a transcript because the worker can resume.
