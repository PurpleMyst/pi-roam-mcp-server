# ChatGPT over an OpenAI tunnel

On Linux, Pi Roam can manage a private outbound tunnel per client. Complete [the quick start through step 2](../README.md#-quick-start) first. Keep that terminal open or [set the data folder again](operations.md#new-terminal). These steps use `dot` for **ChatGPT Dot**. Your ChatGPT workspace must allow custom MCP servers.

1. Get the **full** `tunnel-client` from [OpenAI’s releases](https://github.com/openai/tunnel-client/releases/latest) or [Platform tunnel settings](https://platform.openai.com/settings/organization/tunnels). Choose Linux `amd64` for `x86_64` or `arm64` for `aarch64` (`uname -m`). Verify the archive digest shown by GitHub before extracting. Tested with 0.0.23. Linux `/usr/bin/setpriv` (util-linux) is required. If already installed, check its version instead of replacing it.

   ```sh
   mkdir -p -m 700 "$ROAM_MCP_DIR/roam-mcp"
   install -m 700 /path/to/tunnel-client "$ROAM_MCP_DIR/roam-mcp/tunnel-client"
   "$ROAM_MCP_DIR/roam-mcp/tunnel-client" --version
   ```

2. Create a [dedicated tunnel](https://platform.openai.com/settings/organization/tunnels) for this client. Limit it to your ChatGPT user or intended workspace. The creator needs Tunnels Read + Manage. Create a [runtime key](https://platform.openai.com/settings/organization/api-keys) with Tunnels Read + Use. Do not use an admin key.

3. In a private terminal, replace `tunnel_...` with the ID. Paste the runtime key at the hidden prompt. For automation, pass `--key-file PATH` pointing to an owned, regular private file (0600 or 0400, no symlinks). Use the same version of the CLI and plugin: the CLI stages a private key, and the server promotes it only after checking the alias, tunnel ID, local files and executable. A refused setup preserves any earlier key.

   ```sh
   npx pi-roam-mcp-server \
     tunnel dot --id tunnel_...
   npx pi-roam-mcp-server status
   ```

4. Wait for `online` and a recent poll timestamp. This can take a full poll interval. If it stays unready, check the ID, organization, network, key permissions, and client version. `starting` alone does not establish a working tunnel.

5. In [ChatGPT connector settings](https://chatgpt.com/#settings/Connectors), add a custom MCP server named **Pi Roam MCP Server**. Select **Tunnel**, the same ID, and **No authentication**. The private tunnel gates access. The plugin receives MCP requests on a private Unix socket and adds the client’s bearer only on the local request to Pi. Caller credentials and browser headers stay off that request. Never paste either credential into ChatGPT. If the ID is unavailable, check the attachment to your ChatGPT workspace.

The plugin manages the outbound poller and its retry loop. Disabling the plugin or shutting down Pi stops the poller. No inbound port or separate service is needed. A successful poll does not prove a specific ChatGPT account can use the tunnel. Verify from the client.

For the optional ChatGPT icon, download the [512 × 512 PNG](../.github/readme/icon.png).

## Check a handoff

Pick a session on your Pi. In ChatGPT, give Dot its title or ID and ask:

```text
Follow this session until the
agent finishes its next task.
Summarize what changed here
in ChatGPT, then stop following.
Don’t post in the session.
```

Once Dot confirms, give the agent a short task in Pi Roam. You should get a summary in ChatGPT without having to ask again. Automatic updates require [MCP Events](events.md).

## Rotate or disconnect

Run `tunnel` again with the **same ID** to replace the saved key. Wait for a successful poll before revoking the old key at OpenAI. To switch IDs, disconnect the current tunnel first. Do not attach different clients to one ID.

```sh
npx pi-roam-mcp-server untunnel dot
```

This stops the poller and removes its key copy. The local MCP identity and existing outbound webhooks are separate. [Revoke the alias](operations.md#disable-or-remove) to retire the client, and revoke the remote key separately.

## If the connection fails

- `exited: 1`, `spawn failure` or `startup failure`: check architecture, permissions and supported flags in a foreground terminal:

  ```sh
  "$ROAM_MCP_DIR/roam-mcp/tunnel-client" --version
  "$ROAM_MCP_DIR/roam-mcp/tunnel-client" run --help
  test -x /usr/bin/setpriv
  ```

  The executable must be a regular file, executable and not writable by group or others. The `roam-mcp` folder must be owned by the account running Pi, mode 0700. Child output is discarded to keep secrets out of logs. Don’t start a second poller or paste runtime logs into chat.
- `starting` or `not ready`: verify the executable and key permissions. The plugin can retry automatically after a child exit.
- `waiting for poll`: confirm the tunnel ID, runtime key permissions and outbound access to OpenAI.
- `online` but unavailable in ChatGPT: check user and workspace access to this tunnel. The local `status` cannot verify your ChatGPT permissions.
