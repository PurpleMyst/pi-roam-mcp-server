#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { stderr, stdin } from "node:process";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { control } from "./control.ts";

const command = import.meta.filename.endsWith(".ts") ? "node cli.ts" : "pi-roam-mcp-server";
const help = [
	"Pi Roam MCP Server — manage client access on a running Pi (local owner only).",
	`Usage: ${command} --dir <Pi data directory> COMMAND [ALIAS] [OPTIONS]`,
	"  status                              Show MCP URL, persona IDs and tunnel health",
	"  activity                            Recent tool calls by person (no arguments)",
	'  create reviewer --name "Reviewer"   Create an Editor and private bearer file',
	"  tunnel reviewer --id tunnel_...     Connect or refresh the runtime key",
	"  untunnel reviewer                   Disconnect and remove the local runtime key",
	"  rotate reviewer                     Replace the bearer, keeping the person",
	"  revoke reviewer --yes               Retire this alias and stop its tunnel",
	"",
	"Use a separate alias per trusted client. Tunnel prompts without echo. For automation",
	"pass --key-file PATH (private runtime key, copied, never an admin key). Install",
	"tunnel-client in <dir>/roam-mcp/ first. ROAM_MCP_DIR can supply --dir.",
	"  --json  Machine-readable, no prompts   -h, --help   Show this help",
	"Exit codes: 0 success, 1 operation failed (check status), 2 usage error.",
].join("\n");
class Usage extends Error {}

async function getKey(file?: string) {
	if (file) {
		const info = await lstat(file);
		if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 4096)
			throw new Error("Use a regular 0600 key file of at most 4 KiB.");
		return (await readFile(file, "utf8")).trim();
	}
	if (!stdin.isTTY || !stderr.isTTY) throw new Usage("Supply a 0600 --key-file outside a terminal.");
	stderr.write("OpenAI runtime key (Read + Use, not an admin key; input hidden): ");
	const mute = new Writable({
		write(_chunk, _encoding, done) {
			done();
		},
	});
	const terminal = createInterface({ input: stdin, output: mute, terminal: true, historySize: 0 });
	const abort = new AbortController();
	terminal.once("SIGINT", () => abort.abort());
	terminal.once("close", () => abort.abort());
	try {
		return (await terminal.question("", { signal: abort.signal })).trim();
	} finally {
		terminal.close();
		stderr.write("\n");
	}
}

async function stageKey(dir: string, alias: string, id: string, file?: string) {
	if (!/^tunnel_[a-zA-Z0-9_-]{8,100}$/.test(id)) throw new Usage("Use a dedicated tunnel ID, starting with tunnel_.");
	const { peers } = await control(dir, { action: "status" });
	const p = peers.find((p) => p.alias === alias);
	if (!p?.enabled || !/^[a-z][a-z0-9_-]{0,39}$/.test(alias))
		throw new Error("No matching active persona. Check status.");
	if (p.tunnel && p.tunnel !== id) throw new Error("Use untunnel before changing the tunnel ID.");
	if (peers.some((q) => q.alias !== alias && q.tunnel === id))
		throw new Error("Another persona already uses this tunnel.");
	const folder = join(dir, "roam-mcp");
	const client = await lstat(join(folder, "tunnel-client"));
	if (!client.isFile() || !(client.mode & 0o100) || client.mode & 0o022)
		throw new Error(`Install tunnel-client in ${folder} with mode 0700.`);
	const key = await getKey(file);
	if (!/^[!-~]{20,4096}$/.test(key) || key.startsWith("sk-admin-"))
		throw new Error("Expected a runtime key. Do not use an admin key.");
	const path = join(folder, `${alias}.key`);
	const temp = `${path}.${randomUUID()}`;
	try {
		await writeFile(temp, `${key}\n`, { mode: 0o600, flag: "wx", flush: true });
		await rename(temp, path);
	} finally {
		await rm(temp, { force: true });
	}
}

async function main() {
	const { values: v, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			help: { type: "boolean", short: "h" },
			json: { type: "boolean" },
			dir: { type: "string" },
			name: { type: "string" },
			id: { type: "string" },
			"key-file": { type: "string" },
			yes: { type: "boolean" },
		},
	});
	if (v.help || !positionals.length) {
		console.log(help);
		return;
	}
	const [action, alias] = positionals;
	const base = v.dir ?? process.env.ROAM_MCP_DIR;
	if (!base) throw new Usage("Pass --dir pointing to the Pi data directory.");
	if (
		!["status", "activity", "create", "tunnel", "untunnel", "rotate", "revoke"].includes(action) ||
		positionals.length !== (["status", "activity"].includes(action) ? 1 : 2)
	)
		throw new Usage("Check the command and alias. See --help.");
	if ((action === "create") !== !!v.name) throw new Usage("Only create requires --name.");
	if ((action === "tunnel") !== !!v.id || (action !== "tunnel" && v["key-file"]))
		throw new Usage("Use --id and optionally --key-file with tunnel only.");
	if (action === "revoke" && !v.yes) throw new Usage("Revoke permanently disables an alias. Confirm with --yes.");
	const dir = resolve(base);
	if (action === "tunnel") {
		if (v.json && !v["key-file"]) throw new Usage("--json requires --key-file for tunnel.");
		await stageKey(dir, alias, v.id!, v["key-file"]);
	}
	const data = await control(dir, { action, alias, name: v.name, id: v.id });
	if (v.json) {
		console.log(JSON.stringify({ version: 1, ok: true, data }));
		return;
	}
	if ("activity" in data) {
		for (const row of data.activity) console.log(row.at, row.person, row.operation, row.ok ? "ok" : "error");
		return;
	}
	if ("url" in data) console.log("MCP:", data.url);
	for (const row of "peers" in data ? data.peers : [data]) {
		console.log("%s  %s  %s  %s", row.alias, row.name, row.person, row.enabled ? "enabled" : "revoked");
		if (row.authorizationFile) console.log("  Local Authorization header:", row.authorizationFile);
		if (row.tunnel)
			console.log(
				"  OpenAI:",
				row.tunnel,
				row.health?.state ?? "starting; check status",
				row.health?.lastPoll ?? "",
			);
	}
}
try {
	await main();
} catch (e) {
	const usage = e instanceof Usage || String((e as NodeJS.ErrnoException).code).startsWith("ERR_PARSE_ARGS");
	const message = e instanceof Error ? e.message : "Pi Roam MCP Server operation failed. Check status.";
	const error = { code: usage ? "USAGE" : "CONTROL", message };
	console.error(
		process.argv.includes("--json")
			? JSON.stringify({ version: 1, ok: false, error })
			: `Pi Roam MCP Server: ${message}`,
	);
	process.exitCode = usage ? 2 : 1;
}
