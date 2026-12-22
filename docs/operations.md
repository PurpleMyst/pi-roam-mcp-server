# Operating Pi Roam MCP Server

Use a trusted terminal on the machine running your Pi to add a person, change credentials or disconnect an app. These are owner commands, not MCP tools.

The examples use `node cli.ts` from the repository. If you installed the [local npm package](../CONTRIBUTING.md#preview-the-npm-package), use `pi-roam-mcp-server` in its place.

## Choose your Pi

Open this repository in a terminal on the machine running your Pi. Use the same account that runs Pi Roam. Pick **one** of the following blocks. Confirm the install and keep the repository in place.

**Default Pi**

```sh
pi-roam plugin install . &&
export ROAM_MCP_DIR="$(
  pi-roam paths |
  sed -nE 's/^data +//p'
)"
```

**Named Pi** (replace `work` with your Pi’s name in both commands)

```sh
pi-roam plugin install . \
  --pi work &&
export ROAM_MCP_DIR="$(
  pi-roam paths --pi work |
  sed -nE 's/^data +//p'
)"
```

**Custom directory** (replace the example with the same path you gave `pi-roam --dir`)

```sh
export ROAM_MCP_DIR="/path/to/pi"
pi-roam plugin install . \
  --dir "$ROAM_MCP_DIR"
```

### Add Dot once

Only connect an app you trust with shell access. The next command adds a person with **Editor** at **Global**. If Dot is already set up, skip it.

```sh
node cli.ts create dot \
  --name "ChatGPT Dot"
```

Return to [step 2 of the quick start](../README.md#-quick-start) to check Dot’s roles and connect your app.

## New terminal

Dot stays connected when you close your terminal. In a new terminal, open the repository folder and tell the commands which Pi to use. For your **default Pi**:

```sh
export ROAM_MCP_DIR="$(
  pi-roam paths |
  sed -nE 's/^data +//p'
)"
node cli.ts status
```

For a **named Pi**, replace `work` with its name:

```sh
export ROAM_MCP_DIR="$(
  pi-roam paths --pi work |
  sed -nE 's/^data +//p'
)"
node cli.ts status
```

If you started Pi Roam with **`--dir`**, set `ROAM_MCP_DIR` to that directory. For a single command you can also pass `--dir` directly:

```sh
node cli.ts status \
  --dir "/path/to/pi"
```

The commands above use `sed` to read the **data** row of `pi-roam paths`. If you set `ROAM_MCP_DIR` yourself, use that row, not **config**.

## Local client

Use these settings for an MCP client on the same machine. For ChatGPT, [connect through an OpenAI tunnel](tunnel.md) instead.

```sh
node cli.ts status
```

1. In your app, add a Streamable HTTP server named **Pi Roam MCP Server**.
2. Copy the address on the `MCP:` line. It points to your Pi on this machine.
3. Find the `Local Authorization header` file for `dot`. Set the `Authorization` header to the file’s contents, without the final newline. If the app expects only a token, also omit the `Bearer ` prefix. Never paste the credential into chat.

Go back to [step 4](../README.md#-quick-start) and check the connection from your app.

## Owner commands

Choose a different alias for each app. The alias `dot` identifies the same person even if you change the display name or rotate the credential. Restarting your Pi won’t reset the roles you’ve assigned.

```sh
node cli.ts status
node cli.ts activity
node cli.ts --help
```

`status` shows the address, person IDs, credential file paths and tunnel health without printing secrets. `activity` shows recent calls by person, without prompts or output. A successful call doesn’t mean the agent has finished. Add `--json` for scripts.

### Replace a credential

To invalidate the previous local credential and issue a new one for the same person:

```sh
node cli.ts rotate dot
```

Update any directly connected app with the new header. A managed tunnel restarts automatically. This doesn’t replace the webhook signing secret or [OpenAI tunnel key](tunnel.md#rotate-or-disconnect).

## Disable or remove

To retire a client permanently, revoke it before removing the plugin. Revocation disables the alias, stops its poller and removes local credentials. Existing calls may already have run. The native person, roles, history and any provider-side key remain.

```sh
node cli.ts revoke dot --yes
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

Use the local URL and the current header file for the right alias. An ordinary Roam sign-in is insufficient. Ask the app what name it has on your Pi. If authentication works, inspect that person’s roles and any private boundary. Do not retry a write blindly after a disconnect.

</details>

<details>
<summary><b>Enrollment was interrupted</b></summary>

Check `node cli.ts status` and **This Pi → All people** before creating another alias. Display names do not identify a person uniquely. If a bearer file was lost, rotate it instead of creating another person.

</details>
