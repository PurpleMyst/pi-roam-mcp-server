# ChatGPT over an OpenAI tunnel

On Linux, Pi Roam can manage a private outbound tunnel per client. Complete [the quick start through step 2](../README.md#-quick-start) first. The examples use the local alias `dot` for **ChatGPT Dot** and the same `ROAM_MCP_DIR`. Availability of custom MCP servers and MCP Events depends on the client and workspace.

1. Install a trusted Linux `tunnel-client` executable into the private directory below. Version 0.0.23 was tested. Skip this if the executable is already installed. Linux `/usr/bin/setpriv` is required. Do not install an executable from an unverified source.

   ```sh
   install -m 700 /path/to/tunnel-client "$ROAM_MCP_DIR/roam-mcp/tunnel-client"
   ```

2. Create a [dedicated tunnel](https://platform.openai.com/settings/organization/tunnels) for this client. Limit it to your ChatGPT user or intended workspace. The creator needs Tunnels Read + Manage. Create a [runtime key](https://platform.openai.com/settings/organization/api-keys) with Tunnels Read + Use. Do not use an admin key.

3. In a private terminal, replace `tunnel_...` with the ID. Paste the runtime key at the hidden prompt. For automation, pass `--key-file PATH` pointing to a 0600 file instead.

   ```sh
   node cli.ts tunnel dot --id tunnel_...
   node cli.ts status
   ```

4. Wait for `online` and a recent poll timestamp. This can take a full poll interval. If it stays unready, check the ID, organization, network, key permissions, and client version. `starting` alone does not establish a working tunnel.

5. In [ChatGPT connector settings](https://chatgpt.com/#settings/Connectors), add a custom MCP server named **Pi Roam MCP Server**. Select **Tunnel**, the same ID, and **No authentication**. The private tunnel gates access. The plugin receives MCP requests on a private Unix socket and adds the client’s bearer only on the local request to Pi. Caller credentials and browser headers stay off that request. Never paste either credential into ChatGPT. If the ID is unavailable, check the attachment to your ChatGPT workspace.

The plugin manages the outbound poller and its retry loop. Disabling the plugin or shutting down Pi stops the poller. No inbound port or separate service is needed. A successful poll does not prove a specific ChatGPT account can use the tunnel. Verify from the client.

For the optional ChatGPT icon, download the [512 × 512 PNG](../.github/readme/icon.png).

## Check a handoff

Open an existing session in Pi Roam. In ChatGPT, give ChatGPT Dot the session ID and ask:

> Read this session and follow it with `roam.session.updated`. When the agent next goes idle, read the new messages, summarize what changed, then unsubscribe. Don’t write to the session.

Send the agent a short request in Roam. A summary arriving without another prompt tests the whole path. A successful `events/list` or `events/subscribe` alone does not confirm notification delivery. See [session events](events.md) for what crosses the webhook.

## Rotate or disconnect

Run `tunnel` again with the **same ID** to replace the saved key. Wait for a successful poll before revoking the old key at OpenAI. To switch IDs, disconnect the current tunnel first. Do not attach different clients to one ID.

```sh
node cli.ts untunnel dot
```

This stops the poller and removes its key copy. The local MCP identity and existing outbound webhooks are separate. [Revoke the alias](operations.md#disable-or-remove) to retire the client, and revoke the remote key separately.

## If the connection fails

- `starting` or `not ready`: verify the executable and key permissions. The plugin can retry automatically after a child exit.
- `waiting for poll`: confirm the tunnel ID, runtime key permissions and outbound access to OpenAI.
- `online` but unavailable in ChatGPT: check user and workspace access to this tunnel. The local `status` cannot verify your ChatGPT permissions.
