# Operating Pi Roam MCP Server

Run the CLI as the OS user that runs Pi Roam. It talks to the owner’s local Unix socket. Creating, rotating and revoking identities are not MCP tools.

These examples use `node cli.ts` from the checkout. If you installed the [local npm package](../CONTRIBUTING.md#preview-the-npm-package), substitute `pi-roam-mcp-server` for `node cli.ts`. For example, `pi-roam-mcp-server status` shows the same connection details.

## Choose your Pi

Use **one** installation method. For the default Pi or a named Pi, the data directory printed by `paths` can differ from the config directory. Set `ROAM_MCP_DIR` to the data path or pass `--dir PATH` to `node cli.ts` directly.

**Default Pi**

```sh
pi-roam plugin install "$PWD"
pi-roam paths
```

**Named Pi** (replace `work` with your Pi name)

```sh
pi-roam plugin install "$PWD" --pi work
pi-roam paths --pi work
```

**Custom directory** (the same `--dir` used to start Pi)

```sh
export ROAM_MCP_DIR=/absolute/path/to/pi-data
pi-roam plugin install "$PWD" --dir "$ROAM_MCP_DIR"
```

Continue with [client setup](../README.md#-quick-start). The server uses Pi Roam’s own listener. The local MCP route is `POST /x/purplemyst.mcp/mcp`; use the actual port from `node cli.ts status`. Set the HTTP header from the file contents, stripping the final newline. The value starts with `Bearer `, so strip that prefix too if your client accepts a token rather than a full header.

## Owner commands

Each alias maps to one stable Roam person, independently of the name supplied by an MCP client. Use separate aliases for different clients. Creating an alias applies Global Editor once. Subsequent permission changes in Roam survive rotation and restart.

```sh
node cli.ts create reviewer --name "Reviewer"
node cli.ts status
node cli.ts activity
node cli.ts rotate reviewer
node cli.ts --help
```

`status` reports the local URL, header paths, person IDs and tunnel health without printing secrets. `activity` shows up to 50 recent calls from the current log. It records the operation and person ID, not arguments or results. `ok` means a call returned, not that a shell command or agent succeeded. Add `--json` for automation.

`rotate` replaces a local bearer, not a webhook signing secret or a tunnel API key. Update direct clients. The managed tunnel restarts automatically. See [OpenAI tunnel setup](tunnel.md) to rotate its key.

## Disable or remove

To retire a client permanently, revoke it before removing the plugin. Revocation disables the alias, stops its poller and removes local credentials. Existing calls may already have run. The native person, roles, history and any provider-side key remain.

```sh
node cli.ts revoke reviewer --yes
```

To pause the plugin for everyone on the default Pi, or remove the folder source:

```sh
pi-roam plugin off purplemyst.mcp
pi-roam plugin remove "$PWD"
```

Use the corresponding `--pi NAME` or `--dir PATH` if needed. Turning the plugin back on restores saved configuration; even removal leaves data on disk. Keep the private `roam-mcp/` directory under the Pi data directory protected. Never commit it, share a copy or run two Pis from the same credentials.

## Troubleshooting

<details>
<summary><b>The CLI cannot reach the server</b></summary>

Check `pi-roam status`, `pi-roam paths` and `pi-roam plugin list` for the same Pi. Confirm `purplemyst.mcp`, `pi.sessions`, `pi.coding` and `pi.markdown-documents` are active. The CLI needs the owner’s Unix socket; the plugin is not a standalone Node server.

</details>

<details>
<summary><b>The client gets 401 or cannot see a session</b></summary>

Use the local URL and the current header file for the right alias. An ordinary Roam sign-in is insufficient. Verify the identity with `roam_whoami`. If authentication works, inspect that person’s roles and any private boundary. Do not retry a write blindly after a disconnect.

</details>

<details>
<summary><b>Enrollment was interrupted</b></summary>

Check `node cli.ts status` and People in Pi Roam before creating another alias. Display names do not identify a person uniquely. If a bearer file was lost, rotate it instead of creating another person.

</details>
