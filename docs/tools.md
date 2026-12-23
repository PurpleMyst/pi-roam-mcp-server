# MCP tools

`tools/list` returns the input schemas. Tool names are literal dotted strings. Each call acts as the person bound to the bearer, never the owner or the session’s agent. A listing is not a grant. Roam checks permissions again when you act.

Each person can start 20 tool calls per second with a burst allowance of 120. A rate-limit error means the call didn’t start. Slow down rather than replaying a batch. Discovery and webhook delivery don’t count.

**Upgrading?** [Migrate from 0.1](#migrate-from-01). No old name is an alias. [MCP Events](events.md) uses the same event name as before.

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
| `roam.session.list` | Find live sessions, recent first. `workspace` scopes to a subtree. |
| `roam.session.inspect` | Read parent, main conversation key, model, location, subagents, last reported status and permissions without waking the worker. |
| `roam.thing.list` | List visible things, their home IDs and permissions here. Pass `inherited: true` to include ancestors. |
| `roam.person.list` | Find visible named people and their roles in a workspace. Does not enumerate group members or imply Question eligibility. |

Start with `roam.workspace.list({})`. Keep the actual IDs, not titles. A session is also a workspace: use its `session` ID as `workspace` for operations **on** that place. Its `workspace` field in a session listing is the **parent**. `conversation` is a key within one session, not a session ID.

For example, `roam.session.list` arguments:

```json
{ "query": "android", "limit": 3 }
```

Lists with `offset` accept `next_offset` from a prior page with the same filters. New entries can shift pages. `attention` is session activity, not your inbox.

## Choose a model before the first turn

| Tool | Purpose |
| --- | --- |
| `roam.model.list` | List offered chat models and exact provider/model IDs at `workspace`. Optional `query`, `limit`, `offset`. |
| `roam.project.create` | Create a project in an existing absolute `folder`. Optional `machine` (default This device), `model`, `private`. Returns `workspace`. |
| `roam.session.create` | Create an empty session. Optional `model`, `location`, `shared`. Returns `session`. |
| `roam.session.configure` | Set the inspected main’s model **or** working location and the corresponding session default. No prompt. |

1. List models at the **parent** for a new session or project (`agents: "new"`). Use the **session ID** as `workspace` for an existing session (`agents: "own"`). Choose exact `provider` and `model` IDs, not display names. `partial: true` means some offers could not be resolved. `total` counts matching readable rows. Costs are per million tokens; `context_window` is in tokens. The catalog can refresh; it does not guarantee a working login or a specific thinking level.
2. Create with the intended choice. These are sample arguments to `roam.session.create`; replace IDs and choose a requested level from `thinking_levels`.

```json
{
  "workspace": "PROJECT_ID",
  "name": "Recovery",
  "model": { "provider": "PROVIDER_ID", "model": "MODEL_ID", "thinking": "max" },
  "shared": false
}
```

3. Call `roam.session.inspect` with the returned ID. Creation and configuration do not start an agent turn. Inspect shows **desired** choices, not proof of inference or effective thinking. Only send work when ready.

Omitted choices inherit native defaults. `model: null` selects no model. `shared: false` makes the session private, not invisible to Admins above. A private project is not a session sharing default. Make requires the offered kind and access to the parent; requested machines require Use. An explicit unavailable model is refused, not silently replaced. A lost create receipt is **not** safe to replay. List and reconcile first.

For session creation, `location` is `{ "kind": "folder", "location": { "machine": "ID", "folder": "/work" } }` or `{ "kind": "scratch", "machine": "ID" }`. `null` requests scratch on This device if available. To find machines use `roam.thing.list` with `kind: "pi.environments.machine"`.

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

Pass a search hit directly to `roam.conversation.read`:

```json
{ "session": "SESSION_ID", "conversation": "1", "entry": "42" }
```

A jump requires the conversation and excludes `cursor`. The native index can lag or match intermediate text. Search returns coordinates, not snippets. Use session list for titles. Human chat is not indexed. A stale or filtered hit can yield `not_displayed: true`; there is no fallback to private reasoning or raw tool traces.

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

`chat` adds no new agent prompt, but is not secret from the agent or a guarantee against resuming work. `queue` and `steer` can start paid work. `accepted` is not completion. Pass the inspected `conversation` to send and stop to reject a changed main. Use a fresh `request_id` (1–191 characters); retry **only** identical arguments with the same person, key and explicit conversation. If unguarded, reconcile before trying again.

Compaction can spend tokens. It waits for the task; a busy run can apply the summary later. `task_finished` does not prove a summary was applied (Stop may have canceled it). A timeout does not imply cancellation. Do not retry blindly.

## Handle Questions

| Tool | Purpose |
| --- | --- |
| `roam.request.list` | Inbox: `waiting` (default), `open` or `history`. Pass `next` as `after` in the same section. |
| `roam.request.read` | See choices, eligibility and outcome for one `request`. |
| `roam.request.ask` | Raise a native Question to explicit person IDs from `roam.person.list`. |
| `roam.request.answer` | Answer an eligible Question with `text`. Supply the exact choice when offered. |
| `roam.request.decline` | Decline an eligible Question with an optional reason. |

Example `roam.request.ask` arguments (omit `choices` for free text):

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

Use a fresh key (up to 191 characters) and retry an identical ask only. Reuse depends on Roam retaining the receipt. Only reply when `can_answer` is true. The first reply can settle the Question and resume its agent. Other forms, including elevations, are not approvable here.

## Files and commands

| Tool | Purpose |
| --- | --- |
| `roam.file.list` | Browse a folder through Roam Files, starting at the main working directory. |
| `roam.file.search` | Search paths by `query` below optional `path`. Up to 20 ranked relative hits, not file contents. Optional `only: "folders"`. |
| `roam.file.read` | Read a UTF-8 file up to 1 MiB. Offsets and limits count Unicode code points. |
| `roam.shell.exec` | Run an unsandboxed command in a fresh noninteractive shell with a minimal environment. |

Use the hit’s path relative to the returned search folder. `partial` means the native search may have missed results. Machine Read is scoped to allowed folders and uploads. Machine Use can reach outside the project. Commands need both Editor in the session and machine Use. Pass the `location` from inspect as `expected_location`. Check `exit_code`, `timed_out` and `omitted_bytes`: a returned call can still mean a failed command. Only the last 16 KiB are returned.

## Markdown documents

| Tool | Purpose |
| --- | --- |
| `roam.document.create` | Create live Markdown in a `workspace` or session. |
| `roam.document.read` | Page through Markdown. Offsets and limits count Unicode code points. |
| `roam.document.edit` | Apply ordered replacements atomically. Each old string must match exactly once. |
| `roam.document.write` | Replace all Markdown. Prefer edits on shared documents. |

Find documents with `roam.thing.list` using `kind: "pi.markdown-documents.document"` and optionally `inherited: true`. Use the `thing` ID as `document`. Documents have a 2 MiB UTF-8 limit. Re-read before editing if someone else may have changed the text.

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
