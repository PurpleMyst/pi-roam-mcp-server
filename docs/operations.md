# Operating Pi Roam MCP Server

Use a trusted terminal on the machine running your Pi to add a person, change credentials or disconnect an app. These are owner commands, not MCP tools.

The examples use `npx pi-roam-mcp-server` to run the owner commands without a global install. If you linked a checkout instead, stay in that folder and use `node cli.ts` in place of `npx pi-roam-mcp-server`.

## Choose your Pi

Sign in to the machine as the person who runs Pi Roam. With your Pi running, choose **one** block below and confirm the install. If you already have this plugin, skip to [New terminal](#new-terminal).

**Default Pi**

```sh
pi-roam plugin install \
  npm:pi-roam-mcp-server &&
export ROAM_MCP_DIR="$(
  pi-roam paths |
  sed -nE 's/^data +//p'
)"
```

**Named Pi** (replace `work` with your Pi’s name in both commands)

```sh
pi-roam plugin install \
  npm:pi-roam-mcp-server \
  --pi work &&
export ROAM_MCP_DIR="$(
  pi-roam paths --pi work |
  sed -nE 's/^data +//p'
)"
```

**Custom directory** (replace the example with the same path you gave `pi-roam --dir`)

```sh
export ROAM_MCP_DIR="/path/to/pi"
pi-roam plugin install \
  npm:pi-roam-mcp-server \
  --dir "$ROAM_MCP_DIR"
```

### Add Dot once

Only connect an app you trust with shell access. The next command adds a person with **Editor** at **Global**. If Dot is already set up, skip it.

```sh
npx pi-roam-mcp-server \
  create dot \
  --name "ChatGPT Dot"
```

Return to [step 2 of the quick start](../README.md#-quick-start) to check Dot’s roles and connect your app.

## New terminal

Dot stays connected when you close your terminal. In a new terminal, tell the commands which Pi to use. For your **default Pi**:

```sh
export ROAM_MCP_DIR="$(
  pi-roam paths |
  sed -nE 's/^data +//p'
)"
npx pi-roam-mcp-server status
```

For a **named Pi**, replace `work` with its name:

```sh
export ROAM_MCP_DIR="$(
  pi-roam paths --pi work |
  sed -nE 's/^data +//p'
)"
npx pi-roam-mcp-server status
```

If you started Pi Roam with **`--dir`**, set `ROAM_MCP_DIR` to that directory. For a single command you can also pass `--dir` directly:

```sh
npx pi-roam-mcp-server status \
  --dir "/path/to/pi"
```

The commands above use `sed` to read the **data** row of `pi-roam paths`. If you set `ROAM_MCP_DIR` yourself, use that row, not **config**.

## Local client

Use these settings for an MCP client on the same machine. For ChatGPT, [connect through an OpenAI tunnel](tunnel.md) instead.

```sh
npx pi-roam-mcp-server status
```

1. In your app, add a Streamable HTTP server named **Pi Roam MCP Server**.
2. Copy the address on the `MCP:` line. It points to your Pi on this machine.
3. Find the `Local Authorization header` file for `dot`. Set the `Authorization` header to the file’s contents, without the final newline. If the app expects only a token, also omit the `Bearer ` prefix. Never paste the credential into chat.

Go back to [step 4](../README.md#-quick-start) and check the connection from your app.

## Owner commands

Choose a different alias for each app. The alias `dot` identifies the same person even if you change the display name or rotate the credential. Restarting your Pi won’t reset the roles you’ve assigned.

```sh
npx pi-roam-mcp-server status
npx pi-roam-mcp-server activity
npx pi-roam-mcp-server --help
```

`status` shows the address, live display names, person IDs, credential paths, tunnel health, active subscriptions and next expiry (`subscriptions.nextExpiry` in epoch milliseconds, or null). Of those active subscriptions, `subscriptions.mentions` counts [mention watches](events.md#follow-my-mentions). It never prints keys or callback URLs. `activity` shows the last 50 admitted calls, with result and timing metadata. Add `--json` for scripts, or use `--since 2027-01-01T00:00:00Z --operation roam.shell.exec --session <id> --limit 100`, `--call-id <id>`, and `--before <next_before>` for older pages. `--counters` includes bounded, process-local admission rejection counts; ordinary event discovery is not logged.

Version 2 distinguishes tool invocation return (`ok` / `run`), semantic result (including shell nonzero exits, timeouts and accepted receipts), and reply preparation. A refused invocation is not proof of no side effect; successful reply preparation is not proof that the client received it. A receipt is not a completed agent run. Unknown-outcome errors include an audit lookup ID where available; ordinary refusals retain their existing identical public response.

Audit files are owner-private; no prompts, shell commands, output, raw paths, credentials, or arbitrary errors are stored. Native target references are recorded only after authorization; scoped HMAC correlation tokens link repeated visible requests and cursors without retaining raw keys. A terminal record is best effort, so incomplete calls during crashes may be missing. Old records remain readable in their original schema. The active file rotates at one MiB, retaining all archived segments and any legacy archive; there is no automatic history deletion. Queries are paginated and load one bounded segment at a time.

### Replace a credential

To invalidate the previous local credential and issue a new one for the same person:

```sh
npx pi-roam-mcp-server rotate dot
```

Update any directly connected app with the new header. A managed tunnel restarts automatically. This doesn’t replace the webhook signing secret or [OpenAI tunnel key](tunnel.md#rotate-or-disconnect).

## Update the plugin

For the default Pi, update the plugin you installed from npm:

```sh
pi-roam plugin update \
  npm:pi-roam-mcp-server
```

For a named Pi or custom directory, add `--pi NAME` or `--dir PATH`. Updating keeps your people and credentials. Use the same version of the CLI and plugin, especially for tunnel setup. If you linked a folder instead, update that checkout or npm installation and run `pi-roam apply` for the same Pi.

## Disable or remove

To retire a client permanently, revoke it before removing the plugin. Revocation disables the alias, stops its poller and removes local credentials. Existing calls may already have run. It cancels the client’s subscriptions. The native person, roles, history and any provider-side key remain. Conversely, removing the person in Pi Roam retires the MCP alias, subscriptions, local credentials and managed tunnel. The plugin also checks for missed removals before resuming tunnels on activation. Revoke remote keys separately.

```sh
npx pi-roam-mcp-server revoke dot --yes
```

To pause the plugin for everyone on the default Pi:

```sh
pi-roam plugin off purplemyst.mcp
```

To remove the npm installation instead:

```sh
pi-roam plugin remove \
  npm:pi-roam-mcp-server
```

If Pi Roam couldn’t call npm and you used the fallback in the README, remove the folder link instead:

```sh
pkg=pi-roam-mcp-server
dir="$HOME/.local/share/$pkg"
pi-roam plugin remove \
  "$dir/node_modules/$pkg"
```

For a linked checkout, run `pi-roam plugin remove "$PWD"` in that folder instead.

Use the corresponding `--pi NAME` or `--dir PATH` if needed. Turning the plugin back on restores saved configuration; even removal leaves data on disk. Keep the private `roam-mcp/` directory under the Pi data directory protected. Never commit it, share a copy or run two Pis from the same credentials.

## Troubleshooting

<details>
<summary><b>The CLI cannot reach the server</b></summary>

Check `pi-roam status`, `pi-roam paths` and `pi-roam plugin list` for the same Pi. Confirm `purplemyst.mcp`, `pi.sessions`, `pi.coding`, `pi.markdown-documents`, `pi.environments`, `pi.files`, `pi.harness`, `pi.providers`, `pi.search` and `pi.vcs` are active. For Git reviews also enable `pi.git`.

The CLI uses the owner’s local Unix socket. If Pi is starting, retry shortly. For a long path, run as the same user with the same private `XDG_RUNTIME_DIR` as the server (macOS uses its user temporary directory). The CLI verifies Pi’s short link; it does not create one. The plugin is not a standalone Node server.

On Unix, the owned `roam-mcp/` directory must be mode 0700 and `events.sqlite` a regular 0600 file. Verify ownership and paths before correcting modes. Never point a second Pi at this database.

</details>

<details>
<summary><b>The client gets 401 or cannot see a session</b></summary>

Use the local URL and the current header file for the right alias. An ordinary Roam sign-in is insufficient. Ask the app what name it has on your Pi. If authentication works, inspect that person’s roles and any private boundary. Do not retry a write blindly after a disconnect.

</details>

<details>
<summary><b>Enrollment was interrupted</b></summary>

Check `npx pi-roam-mcp-server status` and **This Pi → All people** before creating another alias. Display names do not identify a person uniquely. If a bearer file was lost, rotate it instead of creating another person.

</details>
