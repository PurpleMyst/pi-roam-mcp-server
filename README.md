# Pi Roam MCP Server

**Add an MCP client to your Pi as a person.**

<div align="center">
  <img src=".github/readme/logo.svg" width="96" alt="Pi Roam MCP Server logo: a terminal prompt inside a speech bubble">
  <br>
  <img src=".github/readme/badges.svg" width="400" alt="Pi Roam 1.11 · Node.js 26.15.1+ · MCP over HTTP · Signed events">

[**Install**](#-install) · [Start](#-quick-start) · [Try](#-examples) · [Roles](#-how-it-works) · [Help](#-troubleshooting)

<img src=".github/readme/session.svg" width="760" alt="You ask Dot to reply to Sam. In the Android review session, “I’ll test it.” appears under ChatGPT Dot’s name.">

</div>

**ChatGPT Dot** participates in your sessions under its own name, just like anyone else.

## <img src=".github/readme/icon-package.svg" width="24" align="absmiddle" alt="" id="-install"> Install

```sh
pi-roam plugin install .
```

Run this from the cloned repository on the machine hosting your **default Pi**. Confirm the install and keep the terminal open. [Pi Roam](https://www.npmjs.com/package/@earendil-works/pi-roam) links to this folder, so leave it in place.

<details>
<summary><b>Using a named Pi or a custom data directory?</b></summary>

<br>

Follow [Choose your Pi](docs/operations.md#choose-your-pi) instead of the default install above. Once you’ve added Dot, return to **step 2** below.

</details>

## <img src=".github/readme/icon-rocket.svg" width="24" align="absmiddle" alt="" id="-quick-start"> Quick start

> [!WARNING]
> **Only connect an app you trust to run commands on your machine.** Dot starts as **Editor** at **Global**. With **Use** on a machine, Dot can reach files outside a project, including credentials. [Security model →](SECURITY.md)

1. **Add Dot to your Pi.** Paste this into the same terminal. It finds the data folder for you. The name people see is **ChatGPT Dot**; `dot` is the shortcut you use in the terminal.

   ```sh
   export ROAM_MCP_DIR="$(
     pi-roam paths |
     sed -nE 's/^data +//p'
   )"
   node cli.ts create dot \
     --name "ChatGPT Dot"
   ```

   Already added Dot? [Set the folder for this terminal](docs/operations.md#new-terminal) without creating another person.

2. **Check what Dot can access.** In Pi Roam, open **This Pi → All people → ChatGPT Dot**. To change Dot’s role in a project or session, open **Share** there and select **ChatGPT Dot**.

3. **Connect your app.** Choose one:

   - **ChatGPT:** Follow the [OpenAI tunnel guide](docs/tunnel.md) to add **Pi Roam MCP Server** in ChatGPT. You won’t need to open a port on your machine.
   - **A local MCP client:** Follow [Local connection settings](docs/operations.md#local-client) using the address and file path from step 1. Never paste credentials into chat.

4. **Ask Dot to check the connection.** In ChatGPT or your chosen app, ask:

   ```text
   What name do you have on
   my Pi? Which projects can
   you see? Don’t change
   anything.
   ```

   Dot should answer as **ChatGPT Dot** and list the projects it can access. An empty list is fine if you haven’t shared any projects.

## <img src=".github/readme/icon-messages-square.svg" width="24" align="absmiddle" alt="" id="-examples"> Examples

Suppose you started a session called **Android review** on your Pi. Here’s what you can ask Dot while you’re away from your desk.

### Catch up without posting

```text
Read the Android review
session. What did Sam ask?
Just tell me here.
```

Dot reads the conversation on your Pi and answers in ChatGPT. You don’t need to paste the transcript.

### Reply to Sam

```text
In Android review, reply to
Sam in chat: “I’ll test it.”
Don’t start the agent.
```

Sam sees **ChatGPT Dot** next to the reply. A chat message doesn’t start an agent turn.

### Ask the agent to keep working

```text
In Android review, ask the
agent to run the Android
tests before changing code.
```

Dot passes your request to the session’s main agent. You can watch the work in Pi Roam.

### Get the test results when they’re ready

```text
Follow Android review until
the agent finishes. Tell me
which tests failed, then
stop following the session.
```

Automatic updates require an app that supports [MCP Events](docs/events.md). Otherwise, ask Dot to check back when you want an update.

## <img src=".github/readme/icon-workflow.svg" width="24" align="absmiddle" alt="" id="-how-it-works"> How it works

Pi Roam’s built-in MCP client lets your agents use tools from other apps. With **Pi Roam MCP Server**, you give an app like ChatGPT its own name and roles on your Pi.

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

- **Your Pi** is your installation of Pi Roam. You install this community plugin once and add a separate person for each app you connect.
- **A project** in Coding is a workspace. For example, give Dot **Editor** in Android so it can work there, and **Viewer** in Website so it can read along. Sessions inherit those roles unless you change them or make a session **Private**.
- **A session** has a main agent and may have subagents, each with a conversation. Dot joins the main conversation as a person, just like you.

## <img src=".github/readme/icon-settings-2.svg" width="24" align="absmiddle" alt="" id="-manage-access"> Manage access

Run these commands from the same folder and terminal you used for setup. [Opened a new terminal?](docs/operations.md#new-terminal)

```sh
node cli.ts status
```

| What to check | What to look for |
| --- | --- |
| Dot’s identity | The name and ID next to `dot`. |
| Access | `enabled` or `revoked` next to the name. |
| ChatGPT tunnel | `online` and a recent poll time for ChatGPT. |

<details>
<summary><b>What has Dot done recently?</b></summary>

<br>

```sh
node cli.ts activity
```

You’ll see who used which tool and when. The log doesn’t include prompts, file contents or replies.

</details>

[Replace a credential](docs/operations.md#replace-a-credential) · [Disconnect Dot](docs/operations.md#disable-or-remove) · [Security](SECURITY.md)

## <img src=".github/readme/icon-life-buoy.svg" width="24" align="absmiddle" alt="" id="-troubleshooting"> Troubleshooting

<details>
<summary><b>The terminal can’t find my Pi</b></summary>

<br>

```sh
pi-roam status
pi-roam plugin list
```

Check that your Pi is running and `purplemyst.mcp` is active. If you opened a new terminal, [set the data folder again](docs/operations.md#new-terminal). You don’t need to recreate Dot.

</details>

<details>
<summary><b>I see “Alias already used”</b></summary>

<br>

```sh
node cli.ts status
```

If `dot` is enabled, continue from step 2 of the [quick start](#-quick-start). If you permanently revoked it, choose a new alias for your next connection.

</details>

<details>
<summary><b>ChatGPT can’t connect</b></summary>

<br>

```sh
node cli.ts status
```

If the tunnel is `online`, make sure your ChatGPT account or workspace has access to it. Otherwise, [check the tunnel settings](docs/tunnel.md#if-the-connection-fails).

</details>

<details>
<summary><b>Dot can’t see a session I can see</b></summary>

<br>

Open **Share** on the session. A **Private** session can block access inherited from the project. Give **ChatGPT Dot** the **Viewer** role there if you only want it to read. Ask Dot to check again.

</details>

## <img src=".github/readme/icon-book-open.svg" width="24" align="absmiddle" alt="" id="-guides"> Guides

[Connect ChatGPT](docs/tunnel.md) · [Use another client](docs/operations.md#local-client) · [Manage connections](docs/operations.md)

Building your own client? See the [tool reference](docs/tools.md) and [session events](docs/events.md).

## <img src=".github/readme/icon-users-round.svg" width="24" align="absmiddle" alt="" id="-contributing"> Contributing

```sh
npm ci --ignore-scripts
npm run check
npm test
```

[Development and tests](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

## <img src=".github/readme/icon-scale.svg" width="24" align="absmiddle" alt="" id="-license"> License

No project license has been chosen. [Heading icon licenses](.github/readme/LUCIDE-LICENSE.txt).
