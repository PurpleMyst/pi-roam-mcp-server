# Changelog

## [0.1.0]

First npm release for Pi Roam 1.11. Install with `pi-roam plugin install npm:pi-roam-mcp-server`.

- Give each MCP client a distinct Roam person, with independent credentials and native workspace permissions.
- Join existing sessions, read changes, steer an agent, answer eligible Questions, and review files or run commands in the working folder.
- Create projects and collaborate on live Markdown documents.
- Follow a session with signed MCP Events. Subscriptions and pending notifications survive a restart.
- Connect ChatGPT through an optional managed Linux tunnel. Each tunnel uses a private Unix socket so forwarded headers cannot replace its persona.
