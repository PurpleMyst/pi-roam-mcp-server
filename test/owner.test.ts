import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { owner, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { root, startPi } from "./pi.ts";

// Exercise the installed owner's interface, including a real server stop/start on the same data.
test("CLI enrollment persists without overriding a subsequent permission change", async (t) => {
	let server = await startPi(t);
	t.after(() => server.close(ctx));
	const run = async (...args: string[]) => {
		const res = await promisify(execFile)(process.execPath, [
			join(root, "cli.ts"),
			"--dir",
			server.dataDir,
			"--json",
			...args,
		]);
		return JSON.parse(res.stdout).data;
	};
	const reviewer = await run("create", "reviewer", "--name", "Reviewer");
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
	const authorization = (await readFile(reviewer.authorizationFile, "utf8")).trim();
	const list = await fetch(fresh.url, {
		method: "POST",
		headers: { authorization, "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "roam.workspace.list" } }),
	});
	assert.equal(list.status, 200);
	const data = (await list.json()) as { result: { structuredContent: { workspaces: { role: string }[] } } };
	assert.equal(data.result.structuredContent.workspaces[0].role, "viewer");
	await assert.rejects(run("revoke", "reviewer"));
	await run("revoke", "reviewer", "--yes");
	await assert.rejects(stat(reviewer.authorizationFile));
	assert.equal((await run("status")).peers[0].enabled, false);
});
