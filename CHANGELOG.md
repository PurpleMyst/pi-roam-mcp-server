# Changelog

## [0.7.0]

- Owner-local audit records measure tool outcomes, duration, response size and bounded diagnostic categories without retaining input, output or raw file paths. Existing audit rows remain readable; rotation archives history without deleting it.
- Owner-local event delivery history and backlog status expose subscription delivery health without message content or signing data. Existing subscriptions and public event payloads are unchanged.
- New read-only `roam.file.inspect` returns native file metadata and viewer links, including binary and large files. Existing native Read/Use permissions still apply.
- Text reads return path, offset and a revision hash. Optional `expected_revision` refuses mismatched content when paging; optional `expected_location` guards file inspect/read.
- Direct Thing links now explicitly select the Coding app in Coding projects and sessions, while Global stays app-neutral.
- Refresh tool discovery for the new tool and optional arguments. Existing identities, credentials and subscriptions remain compatible.

## [0.6.0]

- Workspace, project, session and supported Thing results now include browser links. Links use the selected public address and resolve the current hierarchy when opened. Session views can also include a separate embedded Thing link.
- Exact conversation reads link to the displayed entry, including subagent messages. File and folder reads open the corresponding Roam pane.
- When a link cannot be verified, expect `url: null` and `url_reason`. Do not guess a URL or retry a successful creation. Pass only schema fields into subsequent calls, not whole receipts.
- No new tool, permission or credential is needed. Existing connections and subscriptions are compatible. Contributors can opt into [native Thing links](CONTRIBUTING.md#contribute-a-tool).

## [0.5.1]

- Explicit agent mentions now reach people who prompted or steered the same run. Your own chat and prompt mentions still stay silent.

- `roam.mentioned` now includes completed main-agent progress updates. Read their exact entry before the run finishes. No subscription changes are needed.

## [0.5.0]

Requires Pi Roam 1.12. Keep existing identities, credentials, roles and event subscriptions. Refresh `tools/list` and review client approvals after upgrading.

- **Breaking:** `roam.conversation.persistent_get` and `roam.conversation.persistent_set` are no longer built in. [Migrate Persistent mode](docs/tools.md#persistent-mode) before relying on those names.
- Trusted server plugins can [contribute typed tools](CONTRIBUTING.md#contribute-a-tool) via the v1 registry. The bridge validates inputs, supplies the connected person’s context and handles JSON or PNG results.
- Discovery and calls follow plugin changes. Tools targeting an unavailable native kind disappear until a compatible provider returns. Built-in names take precedence.

## [0.4.0]

Refresh discovery and review client approvals. All 0.3 tools, identities, credentials and session subscriptions remain.

- Discover applicable tools by visible Thing or creatable kind with `roam.thing.describe`. Read individual Instructions and list machines without connecting.
- Create project or session widgets, inspect version and state and change top-level keys. Widget HTML is active code. Native Read includes changing shared state, even for Viewers.
- Create canvas boards, page through items by region and stacking position, and add drawings with caller-chosen IDs.
- Use the exact home for new mutations. No generic invocation, widget source, frame control, submission automation or extra permission system. [Examples and retry rules](docs/tools.md#native-things).
- Read or change [Persistent mode](docs/tools.md#persistent-mode) on the inspected main conversation when the model offers it. Changing it requires Send and an idle main.
- Follow [your own mentions](docs/events.md#follow-my-mentions) with `roam.mentioned`. Native person chips and main-agent `@name` mentions in final answers deliver signed entry references, not message content. `status` shows how many subscriptions follow mentions.

## [0.3.0]

For npm 0.1 users, the [0.2 source changes](#020) below are included. Refresh tool discovery. Existing 0.2 tool names remain available.

- Inspect workspace defaults and permissions, read native version-control reviews and withdraw your own open Questions. Approval forms stay read-only. VCS never falls back to the shell.
- Get a main conversation key at creation when ready. Search with titles, paths and times; navigate filtered hits. Inspect failures and subagents without waking a worker. Busy runs report `working`.
- Filter models by reasoning support. See owner/elevation metadata, Question choices and permitted reply details. Read bounded diagnostics and structural transcript markers.
- Distinguish refusals from unknown outcomes. Send receipts acknowledge a request key, **not** an exact message or mode. Reject outer whitespace in keys and blank answers.
- Share rate limits across tool and event calls without rotating the log on refusals. Bound handshakes, subscriptions, attention retries and catch-up. Recover valid subscriptions beside broken rows.
- Retire removed people’s credentials and tunnels. Stage key changes safely with the matching CLI. Show current names, active subscriptions and recent activity across log rotation.
- Fix long Unix socket paths, startup diagnostics, HTTP framing, protocol negotiation, discovery hints, schema errors and installed guide summaries. Cache parsed headings by file identity and modification time.

## [0.2.0]

Source milestone only. No `v0.2.0` npm release or Git tag.

- **Breaking:** use `roam.<domain>.<operation>` tool names. [Migration table](docs/tools.md#migrate-from-01). Refresh tool discovery and update allowlists. No bearer change required.
- Choose a model, location and sharing at session creation. Set project privacy and model defaults. List available models and configure an existing session without an agent turn.
- List archived places, archive, restore, rename and preview or move workspaces and sessions.
- Search indexed messages, jump to entries, compact the main conversation, ask native Questions and search file paths.
- Discover and read installed Pi Roam and MCP guides, including reference sections, through `roam.docs.list` and `roam.docs.read`.
- Report when opening a transcript may resume work. Limit send keys to 191 characters before namespacing. Return complete stateless MCP responses and discovery cache hints. Rate-limit tool calls per person.

## [0.1.0]

First npm release for Pi Roam 1.11. Install with `pi-roam plugin install npm:pi-roam-mcp-server`.

- Give each MCP client a distinct Roam person, with independent credentials and native workspace permissions.
- Join existing sessions, read changes, steer an agent, answer eligible Questions, and review files or run commands in the working folder.
- Create projects and collaborate on live Markdown documents.
- Follow a session with signed MCP Events. Subscriptions and pending notifications survive a restart.
- Connect ChatGPT through an optional managed Linux tunnel. Each tunnel uses a private Unix socket so forwarded headers cannot replace its persona.
