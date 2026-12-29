# Development

Use Node.js 26.15.1 or later and pnpm 12. The plugin binds to the host’s API at runtime. Development uses the Pi Roam version pinned in `pnpm-lock.yaml`. Keep the working copy outside the Pi data directory.

```sh
pnpm install --frozen-lockfile
pnpm run check
pnpm test
```

The checks cover TypeScript, Biome and `pi-roam plugin check`. Tests use real temporary Pi servers with isolated homes and a faux model. They exercise authorization, sender identity, transcript catch-up, request eligibility and webhook signatures. They do not talk to a live ChatGPT account.

## Optional Persistent mode checks

To exercise the native switch, point `PRMS_PCC` and `PRMS_PCP` at the plugin directories for PCC (`@howaboua/pi-roam-codex-conversion`) and Howaboua Codex (`@howaboua/pi-roam-codex-provider`) when running `pnpm test`. Use trusted, unpacked plugins with their dependencies installed, not Pi data directories. Without them the suite still tests a stock Pi and permission refusals.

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
