#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { stderr, stdin } from "node:process";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { checkTunnel, control, credential } from "./control.ts";

const command = import.meta.filename.endsWith(".ts") ? "node cli.ts" : "pi-roam-mcp-server";
const help = [
	"Pi Roam MCP Server — manage client access on a running Pi (local owner only).",
	`Usage: ${command} --dir <Pi data directory> COMMAND [ALIAS] [OPTIONS]`,
	"  status                              Show MCP URL, people, events and tunnel health",
	"  activity                            Recent tool calls by alias",
	"  activity --json --since ISO --limit 500 --operation NAME --session UUID",
	"             --call-id UUID --before CURSOR --counters (optional filters)",
	'  create dot --name "ChatGPT Dot"     Create an Editor and private bearer file',
	"  tunnel dot --id tunnel_...          Connect or refresh the runtime key",
	"  untunnel dot                        Disconnect and remove the local runtime key",
	"  rotate dot                          Replace the bearer, keeping the person",
	"  revoke dot --yes                    Retire this alias and stop its tunnel",
	"",
	"Use a separate alias per trusted client. Tunnel prompts without echo. For automation",
	"pass --key-file PATH (private runtime key, copied, never an admin key). Install",
	"tunnel-client in <dir>/roam-mcp/ first. ROAM_MCP_DIR can supply --dir.",
	"  --json  Machine-readable, no prompts   -h, --help   Show this help",
	"Exit codes: 0 success, 1 operation failed (check status), 2 usage error.",
].join("\n");
class Usage extends Error {}

async function getKey(file?: string) {
	if (file !== undefined) {
		try {
			return credential(file, 4096);
		} catch {
			throw new Error("Use a regular 0600 key file of at most 4 KiB, not a symlink.");
		}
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

async function tunnel(dir: string, alias: string, id: string, file?: string) {
	if (!/^tunnel_[a-zA-Z0-9_-]{8,100}$/.test(id)) throw new Usage("Use a dedicated tunnel ID, starting with tunnel_.");
	const { peers } = await control(dir, { action: "status" });
	const p = peers.find((p) => p.alias === alias);
	if (!p?.enabled || !/^[a-z][a-z0-9_-]{0,39}$/.test(alias))
		throw new Error("No matching active persona. Check status.");
	if (p.tunnel && p.tunnel !== id) throw new Error("Use untunnel before changing the tunnel ID.");
	if (peers.some((q) => q.alias !== alias && q.tunnel === id))
		throw new Error("Another persona already uses this tunnel.");
	const folder = join(dir, "roam-mcp");
	checkTunnel(folder, alias);
	const key = await getKey(file);
	if (!/^[!-~]{20,4096}$/.test(key) || key.startsWith("sk-admin-"))
		throw new Error("Expected a runtime key. Do not use an admin key.");
	// Only the server can promote the file, under the same lock as revoke and rotate.
	// A refused or lost command cannot make this client unlink a different command's key.
	const stage = randomBytes(16).toString("hex");
	const temp = join(folder, `${alias}.${stage}.key`);
	try {
		await writeFile(temp, `${key}\n`, { mode: 0o600, flag: "wx", flush: true });
		return await control(dir, { action: "install-tunnel", alias, id, stage });
	} finally {
		await rm(temp, { force: true });
	}
}

const options = {
	help: { type: "boolean", short: "h" },
	json: { type: "boolean" },
	dir: { type: "string" },
	name: { type: "string" },
	id: { type: "string" },
	"key-file": { type: "string" },
	yes: { type: "boolean" },
	since: { type: "string" },
	operation: { type: "string" },
	session: { type: "string" },
	"call-id": { type: "string" },
	before: { type: "string" },
	limit: { type: "string" },
	counters: { type: "boolean" },
} as const;
let json = false;
async function main() {
	const { values: v, positionals } = parseArgs({ allowPositionals: true, options });
	json = v.json === true;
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
	if ((action === "create") !== (v.name !== undefined) || v.name?.trim() === "")
		throw new Usage("Only create requires a non-empty --name.");
	if (
		(action === "tunnel") !== (v.id !== undefined) ||
		(action !== "tunnel" && v["key-file"] !== undefined) ||
		v["key-file"]?.trim() === ""
	)
		throw new Usage("Use --id and optionally --key-file with tunnel only.");
	if (v.yes && action !== "revoke") throw new Usage("Use --yes only with revoke.");
	if (action === "revoke" && !v.yes) throw new Usage("Revoke permanently disables an alias. Confirm with --yes.");
	const filters = {
		since: v.since,
		operation: v.operation,
		session: v.session,
		call_id: v["call-id"],
		before: v.before,
		limit: v.limit === undefined ? undefined : Number(v.limit),
		counters: v.counters,
	};
	const hasFilters = Object.values(filters).some((value) => value !== undefined);
	if (hasFilters && action !== "activity") throw new Usage("Use audit filters with activity only.");
	if (
		v.limit !== undefined &&
		(!/^\d+$/.test(v.limit) ||
			!Number.isSafeInteger(filters.limit) ||
			Number(filters.limit) < 1 ||
			Number(filters.limit) > 500)
	)
		throw new Usage("Use --limit 1 through 500.");
	const query = hasFilters
		? Object.fromEntries(Object.entries(filters).filter(([, value]) => value !== undefined))
		: undefined;
	const dir = resolve(base);
	if (action === "tunnel" && json && !v["key-file"]) throw new Usage("--json requires --key-file for tunnel.");
	const data =
		action === "tunnel"
			? await tunnel(dir, alias, v.id!, v["key-file"])
			: await control(dir, { action, alias, name: v.name, ...(query === undefined ? {} : { query }) });
	if (json) {
		console.log(JSON.stringify({ version: 1, ok: true, data }));
		return;
	}
	if ("activity" in data) {
		if (!data.activity.length) console.log("No tool activity recorded.");
		for (const row of data.activity) {
			const status =
				row.reply === "prepared_error"
					? "error"
					: row.result && row.result !== "success" && row.result !== "none"
						? row.result
						: row.ok
							? "ok"
							: "error";
			console.log(
				row.at,
				row.alias ?? row.person,
				row.operation,
				status,
				...(row.duration_ms === undefined ? [] : [row.duration_ms + "ms", row.call_id]),
			);
		}
		if (data.cursor_expired) console.log("Cursor is no longer available.");
		if (data.next_before) console.log("More: --before " + data.next_before);
		if (data.rejected) console.log("Rejected before admission (process-local):", JSON.stringify(data.rejected));
		return;
	}
	if ("url" in data) console.log("MCP:", data.url);
	for (const row of "peers" in data ? data.peers : [data]) {
		console.log(
			"%s  %s  %s  %s",
			row.alias,
			row.name.replace(/\p{Cc}/gu, " "),
			row.person,
			row.enabled ? "enabled" : "revoked",
		);
		if (row.authorizationFile) console.log("  Local Authorization header:", row.authorizationFile);
		if (row.subscriptions) {
			const { active, mentions = 0, nextExpiry } = row.subscriptions;
			console.log(
				"  MCP Events:",
				active,
				`active (${mentions} for mentions)${nextExpiry === null ? "" : `; next expiry ${new Date(nextExpiry).toISOString()}`}`,
			);
		}
		if (row.tunnel)
			console.log(
				"  OpenAI:",
				row.tunnel,
				row.health?.state ?? "starting; check status",
				row.health?.lastPoll ?? "",
			);
		if (row.health?.state.startsWith("exited:") || row.health?.state.endsWith("failure"))
			console.log(
				"  Check the tunnel-client executable, version, tunnel ID, runtime key and outbound network. See docs/tunnel.md.",
			);
	}
}
try {
	await main();
} catch (e) {
	const parseError = String((e as NodeJS.ErrnoException).code).startsWith("ERR_PARSE_ARGS");
	if (parseError) json = parseArgs({ options, allowPositionals: true, strict: false }).values.json === true;
	const usage = e instanceof Usage || parseError;
	const message = e instanceof Error ? e.message : "Pi Roam MCP Server operation failed. Check status.";
	const error = { code: usage ? "USAGE" : "CONTROL", message };
	console.error(json ? JSON.stringify({ version: 1, ok: false, error }) : `Pi Roam MCP Server: ${message}`);
	process.exitCode = usage ? 2 : 1;
}
