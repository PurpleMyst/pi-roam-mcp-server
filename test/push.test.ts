// Real HTTPS request framing over in-memory sockets. No external DNS, live Pi or webhook credentials.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import dns from "node:dns/promises";
import { once } from "node:events";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { type TestContext, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { PersonId } from "@earendil-works/pi-roam/v1";
import { openEvents } from "../events.ts";
import type { Pulse } from "../events-api.ts";
import { connectTo, fixture } from "./pi.ts";

const who = { person: "a" as PersonId, name: "Editor" };
const key = Buffer.alloc(32, 42);
const replacement = Buffer.alloc(48, 17);
const name = "roam.session.updated";
const delivery = {
	mode: "webhook",
	url: "https://callback.example.test/events?r=1",
	secret: `whsec_${key.toString("base64")}`,
};
const subscription = { name, delivery, arguments: { session: "s1", reasons: ["message", "answer"] }, cursor: null };

type Post = { headers: IncomingHttpHeaders; raw: string; body: Record<string, unknown> };
function signed(post: Post, sub: string, ...keys: Buffer[]) {
	const { headers, body, raw } = post;
	assert.equal(headers["x-mcp-subscription-id"], sub);
	const id = headers["webhook-id"];
	assert.ok(typeof id === "string" && id.length > 0);
	if (body.type !== "verification") assert.equal(id, body.eventId);
	const seconds = headers["webhook-timestamp"];
	assert.match(String(seconds), /^\d{10}$/);
	const expected = keys.map(
		(secret) => `v1,${createHmac("sha256", secret).update([id, seconds, raw].join(".")).digest("base64")}`,
	);
	assert.deepEqual(String(headers["webhook-signature"]).split(" ").sort(), expected.sort());
}

/** Feed the real HTTPS client into an HTTP parser in place of dialing the selected IP. */
function callback(t: TestContext) {
	const settings = { ips: ["93.184.216.34"], echo: true, status: 200, connect: () => {} };
	const calls: Post[] = [];
	const dials: https.RequestOptions[] = [];
	const receiver = createServer(async (req, res) => {
		assert.equal(req.method, "POST");
		assert.equal(req.url, "/events?r=1");
		assert.equal(req.headers.host, "callback.example.test");
		assert.equal(req.headers["content-type"], "application/json");
		let raw = "";
		for await (const chunk of req) raw += chunk;
		const body = JSON.parse(raw);
		calls.push({ headers: req.headers, raw, body });
		res.writeHead(settings.status, { Location: "https://redirect.example.test/data" });
		res.end(JSON.stringify({ challenge: settings.echo ? body.challenge : "wrong" }));
		if (body.type !== "verification") receiver.emit("delivery");
	});
	t.mock.method(dns, "lookup", async (host: string) => {
		assert.equal(host, "callback.example.test");
		return settings.ips.map((address) => ({ address, family: isIP(address) }));
	});
	t.mock.method(https.Agent.prototype, "createConnection", (options: https.RequestOptions) => {
		dials.push(options);
		const [client, server] = duplexPair();
		receiver.emit("connection", server);
		queueMicrotask(() =>
			process.nextTick(() => {
				settings.connect();
				client.emit("secureConnect");
			}),
		);
		return client;
	});
	return { settings, calls, dials, receiver };
}

test("MCP follows someone else’s existing session; only new signed metadata leaves the Pi", async (t) => {
	const { workspace, server, call, rpc } = await fixture(t);
	const other = await connectTo(server, "other", "Other");
	const { session } = await other.call("roam.session.create", { workspace, name: "Private title" });
	await other.call("roam.conversation.send", { session, text: "Prior history", mode: "chat", request_id: "before" });
	const { calls, dials, receiver } = callback(t);
	const listed = await rpc("events/list");
	assert.equal(listed.result.events[0].name, name);
	const args = { session, reasons: ["message"] };
	const { result, error } = await rpc("events/subscribe", { name, arguments: args, delivery, cursor: null });
	assert.equal(error, undefined);
	assert.equal(result.cursor, null);
	assert.equal(result.truncated, false);
	const verify = calls[0];
	assert.equal(verify.body.type, "verification");
	assert.equal(typeof verify.body.challenge, "string");
	signed(verify, result.id, key);
	const pushed = once(receiver, "delivery", { signal: AbortSignal.timeout(15_000) });
	const { conversation } = await other.call("roam.conversation.send", {
		session,
		text: "Secret note",
		mode: "chat",
		request_id: "chat",
	});
	await pushed;
	const [, { entry, at }] = (await call("roam.conversation.read", { session })).entries;
	assert.equal(calls.length, 2);
	const post = calls[1];
	signed(post, result.id, key);
	assert.notEqual(post.body.eventId, verify.headers["webhook-id"]);
	assert.deepEqual(post.body, {
		name,
		eventId: post.body.eventId,
		timestamp: new Date(at).toISOString(),
		cursor: null,
		data: { session, conversation, entry, reason: "message", actor: other.person },
	});
	assert.ok(!post.raw.includes("Secret note") && !post.raw.includes("Private title"));
	assert.equal(dials.length, 2);
	for (const dial of dials) {
		assert.equal(dial.host, "93.184.216.34");
		assert.equal(dial.servername, "callback.example.test");
		assert.equal(dial.rejectUnauthorized, true);
	}
	assert.deepEqual(
		(await rpc("events/unsubscribe", { name, arguments: args, delivery: { mode: "webhook", url: delivery.url } }))
			.result,
		{},
	);
});

/** Keep clock, transcript and permission under the test's control across process-like reopenings. */
function setup(t: TestContext) {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
	const dir = mkdtempSync(join(tmpdir(), "roam-mcp-events-"));
	const state = { permitted: true, pulses: [] as Pulse[] };
	const open = () =>
		openEvents({
			dir,
			canRead: async () => state.permitted,
			observe: async (_who, _session, cursor) => ({
				cursor: String(state.pulses.length),
				updates: cursor ? state.pulses.slice(Number(cursor)) : [],
			}),
		});
	let events = open();
	t.after(() => {
		events.close();
		rmSync(dir, { recursive: true });
	});
	return {
		...callback(t),
		state,
		dir,
		async tick(ms = 1000) {
			t.mock.timers.tick(ms);
			await setImmediate();
		},
		reopen() {
			events.close();
			events = open();
		},
		subscribe: (change: Record<string, unknown> = {}, person = who) =>
			events.request(person, "events/subscribe", { ...subscription, ...change }) as Promise<{
				id: string;
				refreshBefore: string;
			}>,
		stop: (person = who) => events.request(person, "events/unsubscribe", subscription),
	};
}

test("refuses broad filters, invalid secrets, unreadable sessions, private addresses and false callback proofs", async (t) => {
	const { settings, state, subscribe, dials, calls, tick } = setup(t);
	for (const args of [
		{},
		{ session: "*" },
		{ session: "s1", reasons: [] },
		{ session: "s1", reasons: ["message", "message"] },
		{ session: "s1", topic: "all" },
	]) {
		await assert.rejects(subscribe({ arguments: args }), { code: -32602 });
	}
	await assert.rejects(subscribe({ delivery: { ...delivery, secret: "whsec_AA==" } }), { code: -32602 });
	state.permitted = false;
	await assert.rejects(subscribe(), { code: -32602 });
	state.permitted = true;
	for (const url of [
		"http://example.test",
		"https://127.1/",
		"https://[::1]/",
		"https://user@example.test/",
		"https://@example.test/",
		"https://example.test:444/",
		"https://example.test/#item",
	]) {
		await assert.rejects(subscribe({ delivery: { ...delivery, url } }), { code: -32015 });
	}
	for (const ip of ["169.254.169.254", "100.64.0.2", "10.0.0.3", "::ffff:127.0.0.1", "fc00::a", "2001:db8::1"]) {
		settings.ips = ["93.184.216.34", ip];
		await assert.rejects(subscribe(), { code: -32015, data: { reason: "blocked_address" } });
	}
	assert.equal(dials.length, 0);
	settings.ips = ["93.184.216.34"];
	settings.status = 302;
	await assert.rejects(subscribe(), { code: -32015, data: { reason: "redirect" } });
	settings.status = 200;
	settings.echo = false;
	await assert.rejects(subscribe(), { code: -32015, data: { reason: "challenge_failed" } });
	state.pulses.push({ id: "e", reason: "message", at: Date.now() });
	await tick();
	assert.equal(calls.length, 2);
	assert.notEqual(calls[0].body.challenge, calls[1].body.challenge);
});

test("refresh preserves cursor, isolates owner/session/filter, rotates keys and expires", async (t) => {
	const { subscribe, stop, tick, state, calls } = setup(t);
	const other = { ...who, person: "other" as PersonId };
	const first = await subscribe({ ttlMs: null });
	assert.equal(Date.parse(first.refreshBefore), Date.now() + 86_400_000);
	const session2 = await subscribe({ arguments: { ...subscription.arguments, session: "s2" }, ttlMs: 1000 });
	const subset = await subscribe({ arguments: { session: "s1", reasons: ["answer"] }, ttlMs: 1000 });
	assert.equal(calls.length, 1);
	const foreign = await subscribe({}, other);
	assert.equal(new Set([first.id, session2.id, subset.id, foreign.id]).size, 4);
	assert.equal(calls.length, 2);
	assert.deepEqual(await stop(other), {});
	assert.deepEqual(await stop(other), {});
	state.pulses.push(
		{ id: "hidden", reason: "idle", at: Date.now() },
		{ id: "visible", reason: "message", at: Date.now() },
	);
	const refresh = await subscribe({
		arguments: { reasons: ["answer", "message"], session: "s1" },
		delivery: { ...delivery, secret: `whsec_${replacement.toString("base64")}` },
		ttlMs: 302_000,
	});
	assert.equal(refresh.id, first.id);
	assert.equal(Date.parse(refresh.refreshBefore), Date.now() + 302_000);
	signed(calls[2], first.id, replacement);
	await tick();
	assert.equal(calls.length, 4);
	signed(calls[3], first.id, replacement, key);
	assert.deepEqual(calls[3].body.data, { session: "s1", reason: "message" });
	state.pulses.push({ id: "later", reason: "answer", at: Date.now() });
	await tick(300_000);
	signed(calls[4], first.id, replacement);
	state.pulses.push({ id: "expired", reason: "message", at: Date.now() });
	await tick();
	assert.equal(calls.length, 5);
});

test("restart resumes a durable ordered queue and subsequent catch-up without resetting backoff", async (t) => {
	const { subscribe, tick, state, calls, settings, dir, reopen } = setup(t);
	// The worker can finish while the client is still proving its callback address.
	settings.connect = () => state.pulses.push({ id: "a", reason: "answer", entry: "1", at: Date.now() });
	const { id } = await subscribe();
	settings.connect = () => {};
	if (process.platform !== "win32") assert.equal(statSync(join(dir, "events.sqlite")).mode & 0o777, 0o600);
	settings.status = 503;
	state.pulses.push({ id: "b", reason: "message", entry: "2", at: Date.now() });
	await tick();
	assert.equal(calls.length, 2);
	signed(calls[1], id, key);
	await tick();
	assert.equal(calls.length, 3);
	settings.status = 200;
	reopen();
	state.pulses.push({ id: "c", reason: "answer", entry: "3", at: Date.now() });
	await tick(); // second failure: two seconds of backoff, even across a restart
	assert.equal(calls.length, 3);
	await tick();
	signed(calls[3], id, key);
	assert.equal(calls[1].raw, calls[3].raw);
	assert.notEqual(calls[1].headers["webhook-timestamp"], calls[3].headers["webhook-timestamp"]);
	await tick();
	reopen();
	await tick();
	assert.deepEqual(
		calls.slice(1).map((c) => c.body.data),
		["1", "1", "1", "2", "3"].map((entry) => ({
			session: "s1",
			reason: entry === "2" ? "message" : "answer",
			entry,
		})),
	);
});

test("unsubscribe and ACL loss during TLS, DNS rebinding and HTTP 410 permanently stop delivery", async (t) => {
	const { settings, subscribe, stop, tick, state, calls, reopen } = setup(t);
	for (const cause of ["stop", "acl", "address", "gone"]) {
		await subscribe();
		const verified = calls.length;
		if (cause === "acl")
			settings.connect = () => {
				state.permitted = false;
			};
		if (cause === "stop")
			settings.connect = () => {
				void stop();
			};
		if (cause === "address") settings.ips = ["127.0.0.1"];
		if (cause === "gone") settings.status = 410;
		state.pulses.push({ id: cause, reason: "answer", at: Date.now() });
		await tick();
		settings.connect = () => {};
		settings.ips = ["93.184.216.34"];
		settings.status = 200;
		state.permitted = true;
		reopen();
		state.pulses.push({ id: `${cause}2`, reason: "answer", at: Date.now() });
		await tick(5000);
		assert.equal(calls.length, verified + (cause === "gone" ? 1 : 0), cause);
	}
});
