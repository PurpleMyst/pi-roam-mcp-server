# Changelog

## [0.2.0] — Unreleased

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
