# Development

Use Node.js 26.15.1 or later and pnpm 12. The plugin binds to the host’s API at runtime. Development uses the Pi Roam version pinned in `pnpm-lock.yaml`. Keep the working copy outside the Pi data directory.

```sh
pnpm install --frozen-lockfile
pnpm run check
pnpm test
```

The checks cover TypeScript, Biome and `pi-roam plugin check`. Tests use real temporary Pi servers with isolated homes and a faux model. They exercise authorization, sender identity, transcript catch-up, request eligibility and webhook signatures. They do not talk to a live ChatGPT account.

## Contribute a tool

In a Pi Roam 1.12 plugin, pin `pi-roam-mcp-server` in `dependencies` for the v1 TypeScript contract. Install and enable the bridge on the Pi separately: importing the package doesn’t run it.

```sh
pnpm add --save-exact pi-roam-mcp-server@0.6.0
```

For example, put this in the `server.ts` of a plugin named `example.labels`:

```ts
import { defineFacet, obj, str, Workspace, type WorkspaceId }
  from "@earendil-works/pi-roam/v1";
import { McpTools, tool } from "pi-roam-mcp-server/contributions";

const label = tool({
  name: "example.workspace.label",
  description: "Read a visible workspace label.",
  input: obj({ workspace: str<WorkspaceId>({ min: 1, max: 200 }) }),
  readOnly: true,
  async run({ workspace }, { ctx, who, refuse }) {
    const place = await ctx.get(Workspace, { workspace });
    if (!place.info.value.present) refuse("Workspace unavailable.");
    return { label: place.info.value.name, reader: who.name };
  },
});

export default defineFacet((_host, self) => {
  self.contribute(McpTools, [label]);
});
```

Apply the plugin and refresh `tools/list`. Call `example.workspace.label` with a `workspace` ID from `roam.workspace.list`. Disable the plugin and list again: the tool disappears. The bridge does not push list-change notifications.

- Contribute an array once per facet. Use a unique prefix and 1–128 ASCII letters, digits, dots, underscores or hyphens. Built-ins win conflicts, then the first declaration in Chord’s registry order. Conflicts are reported.
- `tool` infers the arguments from a Roam object schema. The bridge authenticates the person, rate-limits calls, records activity and validates the input before `run`. Acquire native references with `ctx`, not a server hold. Check the required grants before acting; `who` is for attribution.
- Return JSON data, or `call.picture(metadata, base64Png)` for JSON metadata plus an MCP image block. Only pass client-safe messages to `call.refuse(message)`. Other exceptions are redacted.
- `readOnly`, `destructive` and `openWorld` describe effects. Optional `target: { kind, tick?, home? }` adds scoped discovery via `roam.thing.describe`: omit `tick` for a Make offer, or specify the required tick and `home: true` for home-only operations. This is not a permission check.
- For a kind with a default, session-compatible main view, add `mainView: "board"` to its read target (`tick: "read"`) and its create target. Replace `board` with the Thing ID field in the input or receipt. Supply the actual workspace in the input or return it as `via`. PRMS checks the current placement and Read before adding links to the result or picture metadata. Older hosts ignore this optional v1 field.

## Optional Linux tunnel checks

Install a trusted `tunnel-client` executable and `/usr/bin/setpriv`. Version 0.0.23 was tested. The optional tests use a local proxy and a loopback control-plane stand-in with a dummy key.

```sh
ROAM_MCP_TEST_CLIENT=/path/to/tunnel-client pnpm test
```

## Preview the npm package

`npm pack` keeps the plugin as TypeScript source for Roam. It compiles only the owner CLI and its local control client because Node does not strip TypeScript inside `node_modules`. The host supplies the Pi Roam API. The peer is optional for npm so running the owner command via `npx` doesn’t download a second copy of Pi Roam.

```sh
npm pack --dry-run
```

Review the file list before distribution. The tarball should contain the plugin, documentation and compiled `pi-roam-mcp-server` command, but no test fixtures, CI configuration, local credentials or tunnel executable.

## Release gate

Recheck the public registry and tags; a changelog heading is not proof of publication. Run the checks and test the packed CLI and plugin together. On GitHub, merge the reviewed source and both workflows to `PurpleMyst/pi-roam-mcp-server` on `main` before any release tag.

An npm owner must confirm GitHub Actions trusted publishing for this repository and **`publish.yml`**, with direct publish permission and the matching environment (none in this workflow). No long-lived npm token is needed. Only with owner release authorization, create a new stable tag matching `v` plus the package version on that tested commit. The workflow verifies ancestry and version and publishes the smoke-tested artifact from an isolated OIDC job. Confirm registry version, integrity and provenance before announcing a release.

## Before submitting a change

- Test the public MCP call or owner command, including an access-denied case where appropriate. Do not point tests at a personal Pi.
- Keep plugin titles, versions, `tools/list` descriptions and the [tool reference](docs/tools.md) consistent. Do not log request bodies, tokens, file contents or command output.
- `pnpm run format` formats source. Check the resulting diff before committing. Never include a real Pi data directory or a tunnel executable.
