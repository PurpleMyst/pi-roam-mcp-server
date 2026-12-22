# Pi Roam MCP Server

<img src=".github/readme/icon.png" width="64" align="right" alt="">

**Join an existing [Pi Roam](https://www.npmjs.com/package/@earendil-works/pi-roam) session from ChatGPT or another MCP client.** Each client gets its own Roam identity. You can see who sent each message and choose which workspaces that client can access.

[**Install**](#install) · [Connect](#connect) · [Tools](#tools) · [Session events](docs/events.md) · [Operations](docs/operations.md)

<p align="center">
  <img src=".github/readme/session.svg" width="760" alt="Reviewer sends a message to an existing Pi Roam session. A signed webhook reports the next change.">
</p>

> “Follow the Android review session I started this morning. When the agent finishes, read the diff and tell me which tests are missing.”

Pi Roam MCP Server is a community plugin that accepts Streamable HTTP connections. For automatic updates, the client must also support MCP Events webhooks.

## Install

From the cloned repository on your **Pi Roam 1.11** host (Node.js 26.15.1+):

```sh
pi-roam plugin install "$PWD"
```

This links the folder to the default Pi. Keep the checkout in place. No `npm install` is needed. For a named Pi or a custom data directory, use the [matching install command](docs/operations.md#choose-your-pi) instead.

The examples below run the owner CLI from source as `node cli.ts`. The [local npm package](CONTRIBUTING.md#preview-the-npm-package) provides the same commands as `pi-roam-mcp-server`.

## Connect

> [!WARNING]
> **Only connect clients you trust with shell access.** Creating a client gives a new person Global Editor access. Machine Use can reach files outside a project, including local credentials. A private session is not an OS sandbox.

1. For the default Pi, find the **data** directory with `pi-roam paths`. Substitute that path below. Create one identity per client.

   ```sh
   export ROAM_MCP_DIR=/path/to/data
   node cli.ts create reviewer \
     --name "Reviewer"
   node cli.ts status
   ```

2. Choose a connection:

   - **Local client:** select Streamable HTTP and use the URL from `status`. Load the `Authorization` header from the reported private file. The file already includes `Bearer `. Do not paste it into a conversation.
   - **ChatGPT:** follow the [private tunnel guide](docs/tunnel.md). The plugin starts the outbound OpenAI tunnel client and injects the header locally.

3. Ask the client for a read-only check:

   > Call `roam_whoami`, then list my three most recently active sessions. Don’t send messages or run commands.

   You should see **Reviewer** and the sessions that person can access. In Roam, change roles or exclude a workspace just as you would for another person.

## Tools

| What you want to do | Start with |
| --- | --- |
| Find a session someone else started | `roam_sessions`, `roam_inspect` |
| Read history or send a follow-up | `roam_read`, `roam_send` |
| Steer a run or stop it | `roam_send` with `mode: "steer"`, `roam_stop` |
| Respond to a Question | `roam_inbox`, `roam_request`, `roam_answer` |
| Inspect files or run a command | `roam_files`, `roam_read_file`, `roam_exec` |
| Work on a project or shared document | `roam_create_project`, `roam_edit_document` |

For example, call `roam_send` with these arguments to leave a note for the people in a session without starting a new agent turn:

```json
{
  "session": "SESSION_ID",
  "mode": "chat",
  "text": "I’ll check the tests.",
  "request_id": "review-note-01"
}
```

Use a fresh request ID for each message. Reuse it only to retry the same send. A receipt means Roam accepted the message, not that the agent finished. [All tools and examples →](docs/tools.md)

### Follow a session

Subscribe to `roam.session.updated` for one readable session. The webhook carries metadata, not transcript text. On each notification, call `roam_read` with your last cursor. Clients without push can use the same cursor to check for changes. [Delivery and renewal →](docs/events.md)

## Manage access

```sh
node cli.ts activity
node cli.ts --help
```

Review recent calls without storing prompts or output. To replace a credential or retire a client, see [owner commands](docs/operations.md#owner-commands).

[Operations and troubleshooting](docs/operations.md) · [Development and tests](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md)
