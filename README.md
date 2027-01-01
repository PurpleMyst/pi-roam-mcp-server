# Pi Roam MCP Server

**Add an MCP client to your Pi as a person.**

<div align="center">
  <img src="https://raw.githubusercontent.com/PurpleMyst/pi-roam-mcp-server/main/.github/readme/logo.svg" width="96" alt="Pi Roam MCP Server logo: a terminal prompt inside a speech bubble">
  <br>
  <img src="https://raw.githubusercontent.com/PurpleMyst/pi-roam-mcp-server/main/.github/readme/badges.svg" width="400" alt="Pi Roam 1.12 · Node.js 26.15.1+ · MCP over HTTP · Signed events">

[**Install**](#-install) · [Start](#-quick-start) · [Try](#-examples) · [Roles](#-how-it-works) · [Help](#-troubleshooting)

<img src="https://raw.githubusercontent.com/PurpleMyst/pi-roam-mcp-server/main/.github/readme/session.svg" width="760" alt="You ask Dot to reply to Sam. In the Android review session, “I’ll test it.” appears under ChatGPT Dot’s name.">

</div>

**ChatGPT Dot** participates in your sessions under its own name, just like anyone else.

Ask for a link to a session, a shared Thing or an exact message. [Browser links](docs/tools.md) use Roam’s public address and require normal sign-in. They don’t grant access.

## <img src="https://raw.githubusercontent.com/PurpleMyst/pi-roam-mcp-server/main/.github/readme/icon-package.svg" width="24" align="absmiddle" alt="" id="-install"> Install

```sh
pi-roam plugin install \
  npm:pi-roam-mcp-server
```

This installs the **published npm version**, which may lag this checkout. For unreleased tools, use the checkout instructions below and its matching CLI.

Run this on the machine hosting your **default Pi** while [Pi Roam 1.12](https://www.npmjs.com/package/@earendil-works/pi-roam) is running. Confirm the [npm package](https://www.npmjs.com/package/pi-roam-mcp-server) and keep the terminal open. No clone or global install needed.

**Upgrading from 0.4?** Keep your existing people, credentials and subscriptions. Refresh tool discovery and review approvals. [Persistent mode](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/docs/tools.md#persistent-mode) now needs a separate tool plugin.

<details>
<summary><b>Using a named Pi or a custom data directory?</b></summary>

<br>

Follow [Choose your Pi](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/docs/operations.md#choose-your-pi) instead of the default install above. Once you’ve added Dot, return to **step 2** below.

</details>

<details>
<summary><b>Seeing “npm isn't available to this Pi”?</b></summary>

<br>

Some Pi Roam installations can’t call npm even when your terminal can. If `npm --version` works, run this instead for your default Pi:

```sh
pkg=pi-roam-mcp-server
dir="$HOME/.local/share/$pkg"
npm install --prefix "$dir" \
  "$pkg" &&
pi-roam plugin install \
  "$dir/node_modules/$pkg"
```

Pi Roam links to this folder. Leave it in place and continue to **Quick start**.

</details>

<details>
<summary><b>Installing from a checkout instead?</b></summary>

<br>

From the cloned repository, run:

```sh
pi-roam plugin install .
```

Pi Roam links to this folder, so leave it in place. Run the examples below from that folder using `node cli.ts` instead of `npx pi-roam-mcp-server`. Install only one copy of the plugin.

</details>

## <img src="https://raw.githubusercontent.com/PurpleMyst/pi-roam-mcp-server/main/.github/readme/icon-rocket.svg" width="24" align="absmiddle" alt="" id="-quick-start"> Quick start

> [!WARNING]
> **Only connect an app you trust to run commands on your machine.** Dot starts as **Editor** at **Global**. With **Use** on a machine, Dot can reach files outside a project, including credentials. [Security model →](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/SECURITY.md)

1. **Add Dot to your Pi.** Paste this into the same terminal. It finds your Pi’s data folder. The first time, `npx` may ask to download the setup command. Confirm the package name is `pi-roam-mcp-server`.

   ```sh
   export ROAM_MCP_DIR="$(
     pi-roam paths |
     sed -nE 's/^data +//p'
   )"
   npx pi-roam-mcp-server \
     create dot \
     --name "ChatGPT Dot"
   ```

   People on your Pi see **ChatGPT Dot**. In the terminal, `dot` is the shortcut for that person.

   Already added Dot? [Set the folder for this terminal](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/docs/operations.md#new-terminal) without creating another person.

2. **Check what Dot can access.** In Pi Roam, open **This Pi → All people → ChatGPT Dot**. To change Dot’s role in a project or session, open **Share** there and select **ChatGPT Dot**.

3. **Connect your app.** Choose one:

   - **ChatGPT:** Follow the [OpenAI tunnel guide](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/docs/tunnel.md) to add **Pi Roam MCP Server** in ChatGPT. You won’t need to open a port on your machine.
   - **A local MCP client:** Follow [Local connection settings](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/docs/operations.md#local-client) using the address and file path from step 1. Never paste credentials into chat.

4. **Ask Dot to check the connection.** In ChatGPT or your chosen app, ask:

   ```text
   What name do you have on
   my Pi? Which projects can
   you see? Don’t change
   anything.
   ```

   Dot should answer as **ChatGPT Dot** and list the projects it can access. An empty list is fine if you haven’t shared any projects.

## <img src="https://raw.githubusercontent.com/PurpleMyst/pi-roam-mcp-server/main/.github/readme/icon-messages-square.svg" width="24" align="absmiddle" alt="" id="-examples"> Examples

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
Don’t prompt the agent.
```

Sam sees **ChatGPT Dot** next to the reply. Chat adds no agent prompt. Opening a conversation can still resume pending work.

### Ask the agent to keep working

```text
In Android review, ask the
agent to run the Android
tests before changing code.
```

Dot passes your request to the session’s main agent. You can watch the work in Pi Roam.

### Look up how Pi Roam works

```text
Read the Roles section in the installed Pi Roam guide.
How do roles work in private places? Cite the guide.
```

Dot can read Pi Roam’s own guides, built-in plugin docs and this server’s tool reference directly. Start with `roam.docs.read` and `pi:pi-roam`.

### Check a project board

```text
Find the Storyboard canvas in the Android project. What’s shown
in the first row of sketches? Don’t add or change anything.
```

Dot can read and draw on canvas boards, look up project instructions, list machines and work with shared widgets. Review the HTML before creating a widget: it runs for viewers. Even a Viewer can change its shared state. [Native Things and examples →](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/docs/tools.md#native-things)

### Start with the right model

```text
In the Android project, find the reasoning models available to a
new session. If the one we agreed on is available, create a private
review session with it. Verify the settings without starting a turn.
```

Dot can also change an existing session’s model or working folder without asking the agent to change itself. It needs **Configure** on that session.

### Review changes without starting the agent

```text
In Android review, list changed files and show the patch for the
login screen. Summarize unresolved review comments. No shell.
```

Dot reads Pi Roam’s version-control review directly. It can also check the project’s working folder and model defaults before you create a new session.

### Recover an archived session

```text
Find the archived Android review session. If there is exactly one,
restore it and preview moving it into the Android project. Tell me
what access would change. Don’t move it yet.
```

Restoring a session can resume work. A move keeps the session and its history, but can change people’s access and which machines and models are available.

### Get the test results when they’re ready

```text
Follow Android review until
the agent finishes. Tell me
which tests failed, then
stop following the session.
```

Automatic updates require an app that supports [MCP Events](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/docs/events.md). Otherwise, ask Dot to check back when you want an update.

### Notify Dot when mentioned

```text
Follow your mentions on Pi Roam. When someone mentions you,
read that message and reply in chat if useful.
```

Once Dot [subscribes to mentions](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/docs/events.md#follow-my-mentions), pick its `@` chip in chat or a prompt. The main agent can also mention Dot by name in a progress update or final answer. Dot needn’t wait for a long run to finish. Dot receives a reference to the entry, not its text, and only in sessions it can read.

## <img src="https://raw.githubusercontent.com/PurpleMyst/pi-roam-mcp-server/main/.github/readme/icon-workflow.svg" width="24" align="absmiddle" alt="" id="-how-it-works"> How it works

Pi Roam’s built-in MCP client lets your agents use tools from other apps. With **Pi Roam MCP Server**, you give an app like ChatGPT its own name and roles on your Pi.

<img src="https://raw.githubusercontent.com/PurpleMyst/pi-roam-mcp-server/main/.github/readme/access.svg" width="760" alt="ChatGPT connects through Pi Roam MCP Server as ChatGPT Dot, an Editor in Android and a Viewer in Website.">

- **Your Pi** is your installation of Pi Roam. You install this community plugin once and add a separate person for each app you connect.
- **A project** in Coding is a workspace. For example, give Dot **Editor** in Android so it can work there, and **Viewer** in Website so it can read along. Sessions inherit those roles unless you change them or make a session **Private**.
- **A session** has a main agent and may have subagents, each with a conversation. Dot joins the main conversation as a person, just like you.

## <img src="https://raw.githubusercontent.com/PurpleMyst/pi-roam-mcp-server/main/.github/readme/icon-settings-2.svg" width="24" align="absmiddle" alt="" id="-manage-access"> Manage access

Use the same terminal you used for setup. [Opened a new terminal?](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/docs/operations.md#new-terminal)

```sh
npx pi-roam-mcp-server status
```

| What to check | What to look for |
| --- | --- |
| Dot’s identity | The name and ID next to `dot`. |
| Access | `enabled` or `revoked` next to the name. |
| ChatGPT tunnel | `online` and a recent poll time for ChatGPT. |
| MCP Events | Active subscriptions, how many are for mentions and the next expiry. |

<details>
<summary><b>What has Dot done recently?</b></summary>

<br>

```sh
npx pi-roam-mcp-server activity
```

You’ll see who used which tool and when. The log doesn’t include prompts, file contents or replies.

</details>

[Replace a credential](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/docs/operations.md#replace-a-credential) · [Disconnect Dot](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/docs/operations.md#disable-or-remove) · [Security](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/SECURITY.md)

## <img src="https://raw.githubusercontent.com/PurpleMyst/pi-roam-mcp-server/main/.github/readme/icon-life-buoy.svg" width="24" align="absmiddle" alt="" id="-troubleshooting"> Troubleshooting

<details>
<summary><b>The terminal can’t find my Pi</b></summary>

<br>

```sh
pi-roam status
pi-roam plugin list
```

Check that your Pi is running and `purplemyst.mcp` is active. If you opened a new terminal, [set the data folder again](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/docs/operations.md#new-terminal). You don’t need to recreate Dot.

</details>

<details>
<summary><b>I see “Alias already used”</b></summary>

<br>

```sh
npx pi-roam-mcp-server status
```

If `dot` is enabled, continue from step 2 of the [quick start](#-quick-start). If you permanently revoked it, choose a new alias for your next connection.

</details>

<details>
<summary><b>ChatGPT can’t connect</b></summary>

<br>

```sh
npx pi-roam-mcp-server status
```

If the tunnel is `online`, make sure your ChatGPT account or workspace has access to it. Otherwise, [check the tunnel settings](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/docs/tunnel.md#if-the-connection-fails).

</details>

<details>
<summary><b>Dot can’t see a session I can see</b></summary>

<br>

Open **Share** on the session. A **Private** session can block access inherited from the project. Give **ChatGPT Dot** the **Viewer** role there if you only want it to read. Ask Dot to check again.

</details>

## <img src="https://raw.githubusercontent.com/PurpleMyst/pi-roam-mcp-server/main/.github/readme/icon-book-open.svg" width="24" align="absmiddle" alt="" id="-guides"> Guides

[Connect ChatGPT](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/docs/tunnel.md) · [Use another client](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/docs/operations.md#local-client) · [Manage connections](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/docs/operations.md)

Building your own client? See the [tool reference](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/docs/tools.md) and [session events](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/docs/events.md).

## <img src="https://raw.githubusercontent.com/PurpleMyst/pi-roam-mcp-server/main/.github/readme/icon-users-round.svg" width="24" align="absmiddle" alt="" id="-contributing"> Contributing

```sh
pnpm install --frozen-lockfile
pnpm run check
pnpm test
```

[Add a tool from another plugin](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/CONTRIBUTING.md#contribute-a-tool) · [Development and tests](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/CONTRIBUTING.md) · [Changelog](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/CHANGELOG.md)

## <img src="https://raw.githubusercontent.com/PurpleMyst/pi-roam-mcp-server/main/.github/readme/icon-scale.svg" width="24" align="absmiddle" alt="" id="-license"> License

[MIT](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/LICENSE) © 2026 PurpleMyst. [Heading icon licenses](https://github.com/PurpleMyst/pi-roam-mcp-server/blob/main/.github/readme/LUCIDE-LICENSE.txt).
