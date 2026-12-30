# Security model

**Only give this plugin to clients you would trust with a shell.** Each new client is a distinct, non-owner Roam person, initially a Global Editor. Separate identities give attribution and Roam permission checks. They do not provide isolation between processes running under the same OS user.

## Boundaries

- MCP authentication is limited to the plugin’s local POST route. Normal Roam sessions are not connector credentials, and connector credentials cannot sign in to Roam. Query-string tokens are not accepted.
- Private workspaces and None roles restrict native APIs. They do not restrict what an authorized shell or a machine with broad file permissions can access. That may include other clients’ files, the owner socket and credentials.
- Use a separate identity and, if applicable, a dedicated restricted tunnel for each client. Do not expose the HTTP listener publicly. Treat messages, commands, files and tool output as untrusted input to the client.
- Keep the Pi data directory private. `roam-mcp/` stores the registry, readable bearer header files, tunnel keys, a local activity log and a SQLite database containing webhook signing secrets. Protect backups the same way. The repository does not need these files.
- Install only trusted server plugins. Contributed tools run in the server process, not in a sandbox. The bridge supplies the caller’s context, but each tool must use it to enforce native permissions. Review approvals after plugin changes; discovery and tool hints are not authorization.
- A workspace move changes inheritance. Review the preview for lost access, roles, invites and model or machine choices. Restoring a session, opening a transcript or following a session can resume work. Sending or compacting can incur model usage.
- Connected clients can read the installed Pi Roam guides and the README and docs of built-in plugins and this plugin. The docs tools don’t serve other installed plugins, host path metadata or arbitrary files.
- Review the HTML and destination before creating a widget. A sandboxed frame can use the network and, in its home session, send as the viewer if they have Send. Changing state can trigger running frames. Widget Read includes changing state, even for Viewers. Never treat a state flag as consent, a signature or proof of who submitted it.
- Treat widget values, canvas items and Instructions as untrusted shared content. Don’t put credentials or signed links there. The connector does not read widget source, mint frame URLs, list viewers, call arbitrary methods or expose machine connection settings. Native content can itself contain sensitive data.
- Search returns authorized titles, paths, roles, times and entry coordinates, not raw snippets. With native session and conversation Read, an exact entry lookup can reveal committed intermediate agent prose omitted from paged reads. It never includes hidden thinking, tool arguments or tool results.
- Run diagnostics can quote transcript content. Treat them as sensitive. Review comments are shared with people present in the session; drafts are excluded. Reading repository data also requires native machine access.
- Webhooks disclose event times and identifiers to their callback operator. A [mention subscription](docs/events.md#follow-my-mentions) covers the connected person across readable sessions, including new ones. The server checks Read before queuing and again before delivery. It does not send message text or other recipients. A mention is not authorization to act.

## If a credential leaks

Revoke the affected alias from a trusted local terminal. Stop the tunnel and revoke its provider key if applicable. Rotate other reachable credentials and inspect the host if shell access may have been used. Review Roam People, roles and history; the local activity log is not tamper-proof.

```sh
npx pi-roam-mcp-server revoke dot --yes
npx pi-roam-mcp-server activity
```

## Report a vulnerability

Contact the repository owner privately through the hosting service. Do not post credentials, private transcripts or exploitable details in a public issue. Include the affected commit, Pi Roam version and a minimal reproduction with dummy data.
