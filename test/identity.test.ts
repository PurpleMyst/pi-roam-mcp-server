import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AllPeople, BACKGROUND_CONTEXT as ctx, Person } from "@earendil-works/pi-roam/v1";
import { control } from "../control.ts";
import { connectTo, fixture } from "./pi.ts";

test("only connector credentials on this route, one real identity per client", async (t) => {
	const a = await fixture(t);
	const b = await connectTo(a.server, "other", "Second client");
	const ping = { jsonrpc: "2.0", id: 10, method: "ping" };
	assert.equal((await a.post(ping, { authorization: "" })).status, 401);
	assert.equal((await a.post(ping, { authorization: `Bearer ${a.server.token(a.owner)}` })).status, 401);
	assert.equal((await a.post(ping, { authorization: `${a.authorization}wrong` })).status, 401);
	assert.equal((await fetch(a.url, { headers: { authorization: a.authorization } })).status, 405);
	assert.notEqual(a.person, a.owner.person);
	assert.notEqual(a.person, b.person);
	assert.deepEqual(await a.call("roam.person.self"), { person: a.person, name: "Reviewer" });
	assert.deepEqual(await b.call("roam.person.self"), { person: b.person, name: "Second client" });
	const rotated = await control(a.server.dataDir, { action: "rotate", alias: "reviewer" });
	assert.equal((await a.post(ping)).status, 401);
	const authorization = (await readFile(rotated.authorizationFile, "utf8")).trim();
	assert.equal((await a.post(ping, { authorization })).status, 200);
	await control(a.server.dataDir, { action: "revoke", alias: "reviewer" });
	assert.equal((await a.post(ping, { authorization })).status, 401);
	assert.equal((await b.post(ping)).status, 200);
	await assert.rejects(control(a.server.dataDir, { action: "rotate", alias: "reviewer" }));
	assert.deepEqual(a.server.errors, []);
});

test("owner status follows a native rename; native removal also retires missed credentials at startup", async (t) => {
	const { server, person, owner, post, authorization } = await fixture(t);
	const dir = server.dataDir;
	const file = join(dir, "roam-mcp", "people.json");
	const bearer = join(dir, "roam-mcp", "reviewer.authorization");
	const saved = await readFile(file);
	const status = async () => (await control(dir, { action: "status" })).peers[0];
	await server.host.root(
		async (root) => {
			const self = await root.get(Person, { person });
			await self.renamePerson!({ name: "New name" }, root);
		},
		ctx,
		{ principal: { kind: "person", person, name: "Reviewer" } },
	);
	assert.equal((await status()).name, "New name");
	await server.host.root(
		async (root) => {
			await (await root.get(AllPeople, {})).removePerson({ person }, root);
		},
		ctx,
		{ principal: owner },
	);
	assert.equal((await post({ jsonrpc: "2.0", method: "ping", id: 1 })).status, 401);
	const retired = async () => {
		// Native sign-out is a post-commit job. No status call should be needed to trigger cleanup.
		for (let i = 0; i < 100 && (await stat(bearer).catch(() => undefined)); i++) await delay(20);
		await assert.rejects(stat(bearer), { code: "ENOENT" });
		assert.equal((await status()).enabled, false);
		await assert.rejects(control(dir, { action: "rotate", alias: "reviewer" }));
	};
	await retired();
	// Reproduce a removal while the plugin wasn't loaded: native jobs don't wait for an absent contributor.
	await server.stop(ctx);
	await writeFile(file, saved);
	await writeFile(bearer, authorization, { mode: 0o600 });
	const restarted = await server.restart(ctx);
	t.after(() => restarted.close(ctx));
	await retired();
	assert.deepEqual(restarted.errors, []);
});
