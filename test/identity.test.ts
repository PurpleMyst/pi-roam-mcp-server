import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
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
