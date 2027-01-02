import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { owner, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { root, startPi } from "./pi.ts";

const runCli = promisify(execFile);
const cli = join(root, "cli.ts");

test("owner flags reject misplaced and empty values before contacting Pi", async () => {
	for (const args of [
		["status", "--yes"],
		["status", "--name", ""],
		["status", "--id", ""],
		["create", "dot", "--name", " "],
		["tunnel", "dot", "--id", "tunnel_12345678", "--key-file", ""],
	]) {
		await assert.rejects(runCli(process.execPath, [cli, "--dir", "/nonexistent", "--json", ...args]), {
			code: 2,
			stdout: "",
			stderr: /"code":"USAGE"/,
		});
	}
	await assert.rejects(runCli(process.execPath, [cli, "--dir", "/nonexistent", "status", "--", "--json"]), {
		code: 2,
		stdout: "",
		stderr: /^Pi Roam MCP Server:/,
	});
});

test(
	"owner commands use Pi's private short socket link and distinguish startup",
	{ skip: process.platform !== "linux" },
	async (t) => {
		const dir = await realpath(await mkdtemp(join(tmpdir(), "mcp-link-")));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const data = join(dir, "é".repeat(55));
		const link = join(dir, "pi", createHash("sha256").update(data).digest("hex").slice(0, 16));
		await mkdir(data, { mode: 0o700 });
		await mkdir(join(dir, "pi"), { mode: 0o700 });
		await symlink(data, link);
		let kind = "starting";
		const socket = createServer((client) => {
			client.once("data", () =>
				client.end(`${JSON.stringify({ kind, value: { ok: true, data: { peers: [], url: "local" } } })}\n`),
			);
		});
		socket.listen(join(link, "server.sock"));
		await once(socket, "listening");
		t.after(() => {
			socket.close();
		});
		const status = () => runCli(process.execPath, [cli, "--dir", data, "status"], { env: { XDG_RUNTIME_DIR: dir } });
		for (kind of ["starting", "running"]) await assert.rejects(status(), { code: 1, stderr: /Pi is starting/ });
		kind = "answer";
		// The runtime parent must be private, but the client only needs traversal.
		try {
			await chmod(dir, 0o750);
			await assert.rejects(status(), { code: 1, stderr: /private short socket link/ });
			await chmod(dir, 0o500);
			assert.match((await status()).stdout, /MCP: local/);
		} finally {
			await chmod(dir, 0o700);
		}
	},
);

// Exercise the installed owner's interface, including a real server stop/start on the same data.
test("CLI enrollment persists without overriding a subsequent permission change", async (t) => {
	let server = await startPi(t);
	t.after(() => server.close(ctx));
	const run = async (...args: string[]) => {
		const res = await runCli(process.execPath, [cli, "--dir", server.dataDir, "--json", ...args]);
		return JSON.parse(res.stdout).data;
	};
	const reviewer = await run("create", "reviewer", "--name", "Reviewer");
	const activity = () => runCli(process.execPath, [cli, "--dir", server.dataDir, "activity"]);
	assert.match((await activity()).stdout, /No tool activity recorded/);
	assert.equal((await stat(reviewer.authorizationFile)).mode & 0o777, 0o600);
	await assert.rejects(run("create", "reviewer", "--name", "Duplicate"));
	assert.equal((await run("status")).peers.length, 1);
	const store = await thingsStore(server.host, ctx);
	const me = await owner(server, ctx);
	await store.setRole(
		{
			workspace: store.pi,
			party: { kind: "person", person: reviewer.person },
			role: "viewer",
			by: { kind: "person", person: me.person },
			source: { kind: "manual" },
		},
		ctx,
	);
	server = await server.restart(ctx);
	const fresh = await run("status");
	assert.equal(fresh.peers[0].person, reviewer.person);
	assert.deepEqual(fresh.peers[0].subscriptions, {
		active: 0,
		mentions: 0,
		nextExpiry: null,
		pending: 0,
		oldestAgeMs: null,
		delivery: null,
	});
	const entry = { at: "2026-01-01T00:00:00Z", person: reviewer.person, operation: "roam.person.self", ok: true };
	await writeFile(join(server.dataDir, "roam-mcp", "activity.jsonl"), `${JSON.stringify(entry)}\n`.repeat(3000), {
		mode: 0o600,
	});
	const authorization = (await readFile(reviewer.authorizationFile, "utf8")).trim();
	const list = await fetch(fresh.url, {
		method: "POST",
		headers: { authorization, "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "roam.workspace.list" } }),
	});
	assert.equal(list.status, 200);
	const data = (await list.json()) as { result: { structuredContent: { workspaces: { role: string }[] } } };
	assert.equal(data.result.structuredContent.workspaces[0].role, "viewer");
	const history = (await run("activity")).activity;
	assert.equal(history.length, 50);
	assert.deepEqual(history[0], { ...entry, alias: "reviewer" });
	assert.equal(history.at(-1).operation, "roam.workspace.list");
	assert.match((await activity()).stdout, /reviewer roam.workspace.list ok/);
	await assert.rejects(run("revoke", "reviewer"));
	await run("revoke", "reviewer", "--yes");
	await assert.rejects(stat(reviewer.authorizationFile));
	assert.equal((await run("status")).peers[0].enabled, false);
});
