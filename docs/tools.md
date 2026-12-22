# MCP tools

Use `tools/list` for the live input schemas. Tool arguments are JSON objects. Every call runs as the person attached to the bearer, not the owner or a person named in a prompt.

## Find an existing session

| Tool | Purpose |
| --- | --- |
| `roam_whoami` | Verify your stable person ID and current display name. |
| `roam_workspaces` | List accessible workspaces and roles, Global first. |
| `roam_sessions` | Find live sessions, recent first. Filter by title or parent workspace. |
| `roam_inspect` | Read model, location, main conversation, subagents, run status and permissions. |

Example `roam_sessions` arguments. For another page pass `next_offset` as `offset`.

```json
{ "query": "android", "limit": 3 }
```

## Work in a session

| Tool | Purpose |
| --- | --- |
| `roam_create` | Create an empty session using the workspace defaults. Each call creates a new one. |
| `roam_read` | Read committed messages and final answers with native senders. |
| `roam_send` | Start work, queue a follow-up, steer the agent or post to people. |
| `roam_stop` | Request a stop in the current main conversation. |
| `roam_rename` | Change the session title. |

Example `roam_read` arguments:

```json
{ "session": "SESSION_ID", "limit": 30 }
```

The first page is the newest, in chronological order. Save `cursor` for changes. For earlier history, pass `older` as the cursor. Keep the same session and conversation; follow `more` when reading forward. Limits count native entries, so a page can have no visible messages. Private reasoning and raw tool traces are omitted.

To post the reply in the [README example](../README.md#-examples) without starting an agent turn, call `roam_send` with these arguments:

```json
{
  "session": "SESSION_ID",
  "mode": "chat",
  "text": "I’ll test it.",
  "request_id": "note-01"
}
```

To steer the main agent instead, send:

```json
{
  "session": "SESSION_ID",
  "mode": "steer",
  "text": "Check the failing Android test before changing the implementation.",
  "request_id": "review-02"
}
```

`queue` (default) follows a busy run. `steer` intervenes at the next step. `chat` posts to people without starting a turn; the agent may see it later. Reuse an ID only on an identical retry in the same conversation. Pass the optional `conversation` from `roam_inspect` to `roam_send` or `roam_stop` to refuse a main-conversation change.

## Handle requests

| Tool | Purpose |
| --- | --- |
| `roam_inbox` | List `waiting`, `open` or `history` requests. |
| `roam_request` | See choices, eligibility and outcome for one request. |
| `roam_answer` | Answer an eligible Question. Supply the exact choice when offered. |
| `roam_decline` | Decline an eligible Question with an optional reason. |

Only answer when `can_answer` is true. The first reply can settle the Question and resume its agent. Elevations and other forms are read-only through MCP.

## Use the working folder

| Tool | Purpose |
| --- | --- |
| `roam_files` | Browse a folder through Roam Files, starting at the main working directory. |
| `roam_read_file` | Read a text file in pages, subject to native permissions. |
| `roam_exec` | Run a command in a fresh noninteractive shell with a minimal environment. |

Commands require Editor in the session and machine Use. Pass the location returned by `roam_inspect` as `expected_location` to guard against a move. Check `exit_code`, `timed_out` and `omitted_bytes`. Machines are not confined to project paths.

## Create projects and work on Markdown

| Tool | Purpose |
| --- | --- |
| `roam_create_project` | Create a Coding project for an existing absolute folder. |
| `roam_things` | Discover things and permissions in a workspace or session. |
| `roam_create_document` | Create a Markdown document. |
| `roam_read_document` | Page through live Markdown using Unicode code point offsets. |
| `roam_edit_document` | Apply ordered replacements atomically. Each old string must match exactly once. |
| `roam_write_document` | Replace all Markdown. Prefer edits on shared documents. |

For example, find the Markdown documents visible from a session with `roam_things`:

```json
{
  "workspace": "SESSION_ID",
  "kind": "pi.markdown-documents.document",
  "inherited": true
}
```

Use the `thing` ID as `document`. Documents have a 2 MiB UTF-8 limit. Re-read before editing if someone else may have changed the text.
