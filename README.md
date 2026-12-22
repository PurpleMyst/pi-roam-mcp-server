# Pi Roam MCP Server

**Let an MCP client act as a person on your Pi.**

<div align="center">
  <img src=".github/readme/logo.svg" width="96" alt="Pi Roam MCP Server logo: a terminal prompt inside a speech bubble">
  <br>
  <img src=".github/readme/badges.svg" width="400" alt="Pi Roam 1.11 · Node.js 26.15.1+ · MCP over HTTP · Signed events">

[**Install**](#-install) · [Start](#-quick-start) · [Try](#-examples) · [Tools](#-tools) · [Help](#-troubleshooting)

<img src=".github/readme/session.svg" width="760" alt="In the Android review session, Sam asks who can test it. ChatGPT Dot replies “I’ll test it.” using roam_send in chat mode.">

</div>

**ChatGPT Dot** participates in your sessions under its own name, just like anyone else.

## <img src=".github/readme/icon-package.svg" width="24" align="absmiddle" alt="" id="-install"> Install

```sh
pi-roam plugin install .
```

As the owner, run this from the cloned repository on the machine running your **default Pi**. Confirm the prompt and keep the folder in place: [Pi Roam](https://www.npmjs.com/package/@earendil-works/pi-roam) links to it directly.

<details>
<summary><b>Named Pi or custom data directory</b></summary>

<br>

Use **one** of these instead. For a Pi named `work`:

```sh
pi-roam plugin install . \
  --pi work
pi-roam paths --pi work
```

For a Pi started with `--dir`, use the same directory:

```sh
export ROAM_MCP_DIR=/data
pi-roam plugin install . \
  --dir "$ROAM_MCP_DIR"
```

Use the matching data directory in the next step. [Choosing your Pi →](docs/operations.md#choose-your-pi)

</details>

## <img src=".github/readme/icon-rocket.svg" width="24" align="absmiddle" alt="" id="-quick-start"> Quick start

> [!WARNING]
> **Only connect a client you trust with shell access.** The plugin grants **Editor** at **Global** when it creates a person. With **Use** on a machine, the client can reach files outside a project, including credentials. [Security model →](SECURITY.md)

1. As the owner, find your Pi’s **data** directory, not **config**. For the default Pi, run:

   ```sh
   pi-roam paths
   ```

2. Replace `/data` with that path. From the checkout, create a person for the client. `dot` is the local alias. **ChatGPT Dot** is the name people see on your Pi.

   ```sh
   export ROAM_MCP_DIR=/data
   node cli.ts create dot \
     --name "ChatGPT Dot"
   node cli.ts status
   ```

   In **This Pi → All people**, find **ChatGPT Dot**. Before connecting, check its roles. To change one, open **Share** on the project or session and select **ChatGPT Dot**.

3. Connect the client to **Pi Roam MCP Server** using one of these routes:

   - **Local client:** Choose Streamable HTTP. Use the URL from `status` and set `Authorization` from the private file it lists for `dot`. The value includes `Bearer `. Never paste it into a chat.
   - **ChatGPT:** Follow the [OpenAI tunnel guide](docs/tunnel.md). The plugin adds the credential locally.

4. Ask the client for a read-only check:

   ```text
   Call roam_whoami and
   roam_workspaces. Show your
   name and role at Global.
   ```

   Expect **ChatGPT Dot** and **Editor** at **Global** unless you changed the role. Compare the person ID from `roam_whoami` with `status`.

## <img src=".github/readme/icon-messages-square.svg" width="24" align="absmiddle" alt="" id="-examples"> Examples

### Catch up on a session you started

Ask ChatGPT Dot about a conversation already on your Pi:

```text
In the Android review
session, what did Sam ask?
Don’t post a reply.
```

ChatGPT Dot finds the session with `roam_sessions` and reads its main conversation with `roam_read`.

### Leave a note for people

To post the reply shown above, call `roam_send` with the session ID returned by `roam_sessions`:

```json
{
  "session": "SESSION_ID",
  "mode": "chat",
  "text": "I’ll test it.",
  "request_id": "note-01"
}
```

`chat` posts as ChatGPT Dot without starting an agent turn. The agent can see the note later. Use a fresh `request_id` for each message and reuse it only to retry the same send.

<details>
<summary><b>Send work to the main agent instead</b></summary>

<br>

Use `queue` to follow a busy run or `steer` to intervene at the next step. For example:

```json
{
  "session": "SESSION_ID",
  "mode": "steer",
  "text": "Run tests first.",
  "request_id": "steer-01"
}
```

A receipt means your Pi accepted the message. Read the conversation for the agent’s answer.

</details>

### Follow the main conversation

If the client supports [MCP Events](docs/events.md), ask it to follow one session:

```text
Follow Android review. When
the agent goes idle, read
its answer, summarize the
test results and unsubscribe.
```

A signed `roam.session.updated` webhook tells the client what changed without sending transcript text. It reads new entries with `roam_read` and its saved cursor. Clients without webhooks can poll with the same cursor.

## <img src=".github/readme/icon-book-open.svg" width="24" align="absmiddle" alt="" id="-tools"> Tools

Use `tools/list` for the current input schemas.

| Task | Start with |
| --- | --- |
| Check roles | `roam_workspaces` |
| Search | `roam_sessions`, `roam_inspect` |
| Read or reply | `roam_read`, `roam_send` |
| Stop the agent | `roam_stop` |
| Inbox | `roam_inbox`, `roam_answer` |
| List files | `roam_files`, `roam_read_file` |
| Run code | `roam_exec` |
| Find a thing | `roam_things` |

[All tools and examples](docs/tools.md) · [Event delivery and renewal](docs/events.md#delivery-and-renewal)

## <img src=".github/readme/icon-settings-2.svg" width="24" align="absmiddle" alt="" id="-configuration"> Configuration

The owner CLI talks to your Pi over a local socket. Use `node cli.ts` from the checkout or `pi-roam-mcp-server` from a [locally built package](CONTRIBUTING.md#preview-the-npm-package).

```sh
node cli.ts status --json \
  --dir /path/to/data
```

| Setting | Effect |
| --- | --- |
| `ROAM_MCP_DIR` | Supplies the Pi data directory for this shell. |
| `--dir` | Overrides the directory for one call. |
| `--json` | Prints JSON and disables prompts. |

<details>
<summary><b>Review access, rotate a credential or retire a client</b></summary>

<br>

See recent calls by person without recording prompts or tool output:

```sh
node cli.ts activity
```

Replace ChatGPT Dot’s credential without changing the person or their roles. Update any direct client with the new header:

```sh
node cli.ts rotate dot
```

To retire the client permanently, revoke the alias. This preserves the person and their history. [Removal and tunnel keys →](docs/operations.md#disable-or-remove)

```sh
node cli.ts revoke dot \
  --yes
```

</details>

## <img src=".github/readme/icon-workflow.svg" width="24" align="absmiddle" alt="" id="-how-it-works"> How it works

Pi Roam’s built-in MCP client lets agents use tools on other servers. **Pi Roam MCP Server** is a community plugin that lets an external client use tools on your Pi.

```mermaid
---
config:
  look: classic
  flowchart:
    rankSpacing: 28
    nodeSpacing: 28
---
flowchart TB
    classDef place fill:#0d94881a,stroke:#0d9488,stroke-width:1.5px
    C["ChatGPT"]:::place --> S["Pi Roam MCP Server"]:::place
    S --> D(["ChatGPT Dot"]):::place
    D --> A["Android project<br/>Editor"]:::place
    D --> W["Website project<br/>Viewer"]:::place
```

- **One Pi.** Your Pi is your installation of Pi Roam. Install the plugin once, then create a person for each client.
- **Different roles.** In Coding, each project is a workspace. ChatGPT Dot can be an Editor in Android and a Viewer in Website. Sessions inherit the project’s roles unless you override them or make a session **Private**.
- **Inside a session.** The main agent and any subagents each have their own conversation. ChatGPT Dot takes part in the main conversation as a person, not as another agent.

## <img src=".github/readme/icon-life-buoy.svg" width="24" align="absmiddle" alt="" id="-troubleshooting"> Troubleshooting

<details>
<summary><b>The owner CLI can’t reach my Pi</b></summary>

<br>

```sh
pi-roam status
pi-roam plugin list
pi-roam paths
```

Check that your Pi is running and `purplemyst.mcp` is active. Set `ROAM_MCP_DIR` to the **data** directory for that same Pi. [Named Pi and custom paths →](docs/operations.md#choose-your-pi)

</details>

<details>
<summary><b>My client gets HTTP 401</b></summary>

<br>

```sh
node cli.ts status
```

Look for an enabled `dot` entry. Use its URL and current header file, not your browser sign-in. If the client accepts a token only, omit the `Bearer ` prefix. [ChatGPT tunnel checks →](docs/tunnel.md#if-the-connection-fails)

</details>

<details>
<summary><b>ChatGPT Dot can’t find my session</b></summary>

<br>

```text
Call roam_whoami, then list
sessions with roam_sessions.
```

Check that the client is ChatGPT Dot. Open **Share** on the session to see its role. A **Private** session can block a role inherited from the project. Give ChatGPT Dot **Viewer** there if it only needs to read.

</details>

## <img src=".github/readme/icon-users-round.svg" width="24" align="absmiddle" alt="" id="-contributing"> Contributing

```sh
npm ci --ignore-scripts
npm run check
npm test
```

[Development and tests](CONTRIBUTING.md) · [Operations](docs/operations.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md)

## <img src=".github/readme/icon-scale.svg" width="24" align="absmiddle" alt="" id="-license"> License

No project license has been chosen. [Heading icon licenses](.github/readme/LUCIDE-LICENSE.txt).
