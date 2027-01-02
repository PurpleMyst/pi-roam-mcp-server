// Real HTTPS request framing over in-memory sockets. No external DNS, live Pi or webhook credentials.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import dns from "node:dns/promises";
import { once } from "node:events";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { duplexPair } from "node:stream";
import { type TestContext, test } from "node:test";
import { setTimeout as delay, setImmediate } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx, type PersonId, type SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { mentionPart, PartyMention } from "@earendil-works/pi-roam/v1/mentions";
import { AgentConversation, type SendPart } from "@earendil-works/pi-roam/v1/sessions";
import { callAnswer, testModelProvider } from "@earendil-works/pi-roam/v1/testing";
import { control } from "../control.ts";
import { openEvents } from "../events.ts";
import type { Observe, Pulse } from "../events-api.ts";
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
const mentions = { name: "roam.mentioned", delivery, arguments: {} };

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
	const { workspace, server, person, call, rpc } = await fixture(t);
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
	const { peers } = await control(server.dataDir, { action: "status" });
	assert.deepEqual(peers.find((p) => p.person === person)?.subscriptions, {
		active: 1,
		mentions: 0,
		nextExpiry: Date.parse(result.refreshBefore),
		pending: 0,
		oldestAgeMs: null,
		delivery: null,
	});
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

test("mentions follow native chips and final @names, not examples, self-messages or private sessions", async (t) => {
	const { server, person, workspace, owner, rpc, call } = await fixture(t);
	const other = await connectTo(server, "other", "Reviewer Two");
	const script = [
		"Reply to @Reviewer.",
		"@Reviewer Two, not x@Reviewer or @Reviewer2 or `@Reviewer`.\n\n> @Reviewer\n\n```\n@Reviewer\n```",
		"Ask @Reviewer about the other project.",
		"**@Lead Reviewer**, please review. Thanks, @Lead Reviewer!",
		"Please review, @Reviewer.",
	];
	const provider = await testModelProvider(server, { workspace, by: owner, script }, ctx);
	const model = { provider, model: "faux-1", thinking: "off" };
	const { calls, receiver } = callback(t);
	assert.ok((await rpc("events/list")).result.events.some((event: { name: string }) => event.name === mentions.name));
	const { result, error } = await rpc("events/subscribe", mentions);
	assert.equal(error, undefined);
	const { peers } = await control(server.dataDir, { action: "status" });
	assert.equal(peers.find((p) => p.person === person)?.subscriptions?.mentions, 1);
	const chip = mentionPart(PartyMention, { kind: "person", person }, "Reviewer");
	const elsewhere = mentionPart(PartyMention, { kind: "person", person: other.person }, "Reviewer");
	async function send(
		target: { session: SessionId; conversation: ConversationKey },
		to: "people" | "agent",
		...parts: SendPart[]
	) {
		await server.host.root(
			async (root) => {
				const native = await root.get(AgentConversation, target);
				await native.submit!({ to, parts, whenBusy: "followUp", requestId: crypto.randomUUID() }, root);
			},
			ctx,
			{ principal: owner },
		);
	}
	const create = async (shared: boolean) => {
		const { session, conversation } = await other.call("roam.session.create", {
			workspace,
			name: "Secret",
			shared,
			model,
		});
		return { session, conversation };
	};
	await send(await create(false), "people", chip);
	const chat = await create(true);
	await send(chat, "people", "@Reviewer ", elsewhere);
	await send(chat, "people", chip, " secret chat ", chip);
	const prompt = await create(true);
	// My own chips stay silent. The agent addressing me explicitly is a separate event.
	await server.host.root(
		async (root) => {
			const native = await root.get(AgentConversation, prompt);
			for (const to of ["people", "agent"] as const)
				await native.submit!({ to, parts: [chip], whenBusy: "followUp", requestId: crypto.randomUUID() }, root);
		},
		ctx,
		{ principal: { kind: "person", person, name: "Reviewer" } },
	);
	const waitFor = async (count: number) => {
		const signal = AbortSignal.timeout(20_000);
		while (calls.length < count + 1) await once(receiver, "delivery", { signal });
	};
	await waitFor(2);
	await send(prompt, "agent", "Secret question for ", chip);
	await waitFor(3);
	// The newest input chip wins over a person with a matching display name.
	await send(prompt, "agent", "Someone else: ", elsewhere);
	await send(prompt, "agent", "Ask ", mentionPart(PartyMention, { kind: "person", person }, "Lead Reviewer"));
	await waitFor(5);
	await send(prompt, "agent", "Back to ", chip);
	await waitFor(7);
	// No previous chip: resolve the answer against the session’s own list of people.
	const fresh = await create(true);
	await send(fresh, "agent", "Request a review");
	await waitFor(8);
	const expected = [
		[chat, "message", "@Reviewer secret chat @Reviewer"],
		[prompt, "answer", script[0]],
		[prompt, "message", "Secret question for @Reviewer"],
		[prompt, "message", "Ask @Lead Reviewer"],
		[prompt, "answer", script[3]],
		[prompt, "message", "Back to @Reviewer"],
		[prompt, "answer", script[4]],
		[fresh, "answer", script[0]],
	] as const;
	for (const [i, [target, reason, text]] of expected.entries()) {
		const post = calls[i + 1];
		signed(post, result.id, key);
		const data = post.body.data as { entry: string };
		assert.equal(post.body.name, mentions.name);
		assert.deepEqual(data, {
			...target,
			entry: data.entry,
			reason,
			...(reason === "message" && { actor: owner.person }),
		});
		const read = await call("roam.conversation.read", { ...target, entry: data.entry });
		assert.equal(read.entries[0].text, text);
	}
	assert.equal(calls.length, expected.length + 1);
});

// The final answer cannot exist until the test releases the last tool.
test("completed main utterances arrive once each while the tool is still outstanding", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "roam-rounds-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const gate = join(dir, "hold");
	const start = join(dir, "start");
	writeFileSync(start, "");
	writeFileSync(gate, "");
	writeFileSync(
		join(dir, "plugin.json"),
		JSON.stringify({
			name: "sample.rounds",
			version: "1",
			title: "Rounds",
			description: "Synthetic model rounds.",
			default: "on",
		}),
	);
	copyFileSync(join(import.meta.dirname, "rounds.ts"), join(dir, "worker.ts"));
	const { server, owner, workspace, person, store, rpc, call } = await fixture(t, [dir]);
	const other = await connectTo(server, "driver", "Reviewer Two");
	const round = (prose: string[], hold = false) =>
		callAnswer("unavailable", { prose, arg: "private @Reviewer", ...(hold && { gate }) });
	const first = ["Progress.", "**@Reviewer**, please check. Thanks @Reviewer!"];
	const second = ["Another question (@Reviewer)."];
	const last = "Final for @Reviewer.";
	const continued = "Continuing for @Reviewer.";
	const deciding = "Deciding for @Reviewer.";
	const script = [
		round(["I heard you."]),
		"Ready.",
		callAnswer("unavailable", { prose: ["Working."], gate: start }),
		round([
			"x@Reviewer @Reviewer2 @Reviewer_ @Reviewer Two `@Reviewer` [@Reviewer](https://example.test)\n\n> @Reviewer",
		]),
		round(["He said \"@Reviewer.\" Also ‘@Reviewer’ or “ask @Reviewer later.” and '@Reviewer'."]),
		round(first),
		...Array.from({ length: 26 }, () => round([])),
		continued,
		deciding,
		round(second, true),
		last,
	];
	const provider = await testModelProvider(server, { workspace, by: owner, script }, ctx);
	const receipt = await other.call("roam.session.create", {
		workspace,
		shared: true,
		name: "Run",
		model: { provider, model: "faux-1", thinking: "off" },
	});
	const target = { session: receipt.session, conversation: receipt.conversation };
	const { calls, receiver } = callback(t);
	const { result } = await rpc("events/subscribe", mentions);
	const waitFor = async (count: number) => {
		const signal = AbortSignal.timeout(15_000);
		while (calls.length < count + 1) await once(receiver, "delivery", { signal });
	};
	const check = async (index: number, expected: string, state: string, intermediate = false) => {
		const post = calls[index];
		signed(post, result.id, key);
		const { entry } = post.body.data as { entry: string };
		assert.deepEqual(post.body, {
			name: mentions.name,
			eventId: post.body.eventId,
			timestamp: post.body.timestamp,
			cursor: null,
			data: { ...target, entry, reason: "answer" },
		});
		const read = await call("roam.conversation.read", { ...target, entry });
		assert.equal(read.state, state);
		assert.deepEqual(read.entries, [
			{
				entry,
				at: read.entries[0]?.at,
				kind: "answer",
				text: expected,
				...(intermediate && { intermediate: true }),
			},
		]);
		return entry;
	};
	let held: string;
	try {
		await call("roam.conversation.send", { ...target, text: "My own prompt", request_id: "echo" });
		await call("roam.conversation.send", { ...target, text: "x".repeat(90000), request_id: "long" });
		const signal = AbortSignal.timeout(15000);
		while (!existsSync(`${start}.held`)) await delay(20, undefined, { signal });
		await call("roam.conversation.send", { ...target, text: "Check progress", mode: "steer", request_id: "steer" });
		rmSync(start);
		await waitFor(4);
		const a = await check(1, first.join("\n\n"), "working", true);
		await check(2, continued, "working");
		await check(3, deciding, "working");
		held = await check(4, second[0], "working", true);
		assert.notEqual(a, held);
		assert.equal((await rpc("events/subscribe", mentions)).result.id, result.id);
		assert.deepEqual(
			(await call("roam.conversation.read", { ...target, limit: 100 })).entries
				.map((e: { text: string }) => e.text)
				.slice(-3),
			["Check progress", continued, deciding],
		);
	} finally {
		rmSync(start, { force: true });
		rmSync(gate, { force: true });
	}
	await waitFor(5);
	await check(5, last, "idle");
	await other.call("roam.conversation.compact", target);
	assert.equal((await call("roam.conversation.read", { ...target, limit: 1 })).entries[0].kind, "compaction");
	assert.equal((await call("roam.conversation.read", { ...target, entry: held })).entries[0].text, second[0]);
	assert.equal(calls.length, 6);
	assert.equal(new Set(calls.slice(1).map((post) => post.body.eventId)).size, 5);
	await store.setRole(
		{
			workspace: target.session,
			party: { kind: "person", person },
			role: "none",
			by: { kind: "person", person: owner.person },
			source: { kind: "manual" },
		},
		ctx,
	);
	await assert.rejects(call("roam.conversation.read", { ...target, entry: held }), /unavailable|denied/i);
});

/** Keep clock, transcript and permission under the test's control across process-like reopenings. */
function setup(t: TestContext, observe?: Observe) {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
	const dir = mkdtempSync(join(tmpdir(), "roam-mcp-events-"));
	const state = { permitted: true, pulses: [] as Pulse[] };
	const open = () =>
		openEvents({
			dir,
			canRead: async () => state.permitted,
			observe:
				observe ??
				(async (_who, _session, cursor) => ({
					cursor: String(state.pulses.length),
					updates: cursor ? state.pulses.slice(Number(cursor)) : [],
				})),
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
		open,
		async tick(ms = 1000) {
			t.mock.timers.tick(ms);
			await setImmediate();
		},
		get events() {
			return events;
		},
		reopen(maintenance?: (db: DatabaseSync) => void) {
			events.close();
			if (maintenance) {
				using db = new DatabaseSync(join(dir, "events.sqlite"));
				maintenance(db);
			}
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

test("mentions belong to the subscriber; losing Read even during TLS drops only that session's event", async (t) => {
	const observe = t.mock.fn(async () => null);
	const env = setup(t, observe);
	const { subscribe, tick, calls, state, settings, reopen } = env;
	await assert.rejects(subscribe({ ...mentions, arguments: { person: "other" } }), { code: -32602 });
	const { id } = await subscribe(mentions);
	const ping = (session: string, actor?: string) =>
		env.events.mention({ people: [who.person], session, actor, conversation: "1", entry: "2" });
	await ping("echo", who.person);
	state.permitted = false;
	await ping("private");
	state.permitted = true;
	await ping("revoked");
	settings.connect = () => {
		state.permitted = false;
	};
	await tick();
	settings.connect = () => {};
	state.permitted = true;
	await ping("shared");
	reopen();
	assert.equal((await subscribe(mentions)).id, id);
	await tick(5000);
	reopen();
	await ping("shared");
	await tick(5000);
	assert.deepEqual(
		calls.filter((c) => c.body.eventId).map((c) => c.body.data),
		[{ session: "shared", reason: "answer", conversation: "1", entry: "2" }],
	);
	await env.events.request(who, "events/unsubscribe", mentions);
	assert.equal(env.events.stats(who.person).active, 0);
	assert.equal(observe.mock.callCount(), 0);
});

test("refuses broad filters, invalid secrets, unreadable sessions, private addresses and false callback proofs", async (t) => {
	const { settings, state, subscribe, dials, calls, tick } = setup(t);
	for (const args of [
		{},
		{ session: "*" },
		{ session: "s".repeat(201) },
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

test("pending handshakes leave room for another person", async (t) => {
	const { subscribe } = setup(t);
	const other = { ...who, person: "other" as PersonId };
	const pending = Array.from({ length: 4 }, (_, i) => subscribe({ arguments: { session: `pending${i}` } }));
	await Promise.all([...pending, assert.rejects(subscribe(), { code: -32603 }), subscribe({}, other)]);
});

test("unsubscribe during verification reports cancellation, not a webhook timeout", async (t) => {
	const { subscribe, stop, settings, calls } = setup(t);
	settings.connect = () => void stop();
	await assert.rejects(subscribe(), { code: -32015, data: { reason: "cancelled" } });
	assert.equal(calls.length, 0);
});

test("subscription caps hold at commit, preserve renewals and leave another person room after restart", async (t) => {
	const env = setup(t);
	const { subscribe, reopen } = env;
	const first = await subscribe({ ttlMs: 2000 });
	const add = (n: number) => subscribe({ arguments: { session: `s${n}` } });
	for (let n = 2; n <= 31; n++) await add(n);
	const last = await Promise.allSettled([add(32), add(33)]);
	assert.equal(last.filter((r) => r.status === "fulfilled").length, 1);
	reopen();
	await assert.rejects(add(34), { code: -32603 });
	assert.deepEqual(env.events.stats(who.person), {
		active: 32,
		mentions: 0,
		nextExpiry: Date.now() + 2000,
		pending: 0,
		oldestAgeMs: null,
		delivery: null,
	});
	assert.equal((await subscribe()).id, first.id);
	const other = { ...who, person: "other" as PersonId };
	await subscribe({}, other);
	const pendingRefresh = subscribe();
	env.events.revoke(who.person);
	await assert.rejects(pendingRefresh, { code: -32015, data: { reason: "cancelled" } });
	reopen();
	assert.deepEqual(env.events.stats(who.person), {
		active: 0,
		mentions: 0,
		nextExpiry: null,
		pending: 0,
		oldestAgeMs: null,
		delivery: null,
	});
	assert.equal(env.events.stats(other.person).active, 1);
});

test("refresh preserves cursor, isolates owner/session/filter, rotates keys and expires", async (t) => {
	const { subscribe, stop, tick, state, calls } = setup(t);
	const other = { ...who, person: "other" as PersonId };
	const first = await subscribe({ ttlMs: null });
	assert.equal(Date.parse(first.refreshBefore), Date.now() + 86_400_000);
	const session2 = await subscribe({
		arguments: { ...subscription.arguments, session: `s.${"x".repeat(198)}` },
		ttlMs: 1000,
	});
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

test("a failed second open leaves the first owner’s exclusive lock intact across processes", (t) => {
	const { dir, events, open } = setup(t);
	assert.throws(() => open().close(), { errcode: 5 }); // SQLITE_BUSY
	// SQLite coordinates handles inside one process separately from the OS file lock.
	const probe = `
		const { DatabaseSync } = require("node:sqlite");
		const db = new DatabaseSync(process.argv[1]);
		try { db.exec("BEGIN EXCLUSIVE; ROLLBACK;"); console.log("free"); }
		catch (error) { if (error.errcode !== 5) throw error; console.log("busy"); }
	`;
	const lock = () =>
		execFileSync(process.execPath, ["-e", probe, join(dir, "events.sqlite")], { encoding: "utf8" }).trim();
	assert.equal(lock(), "busy");
	events.close();
	assert.equal(lock(), "free");
});

test("restart discards only corrupt rows with a redacted warning; unknown database versions still fail closed", async (t) => {
	const { subscribe, reopen, tick, state, calls } = setup(t);
	const good = await subscribe();
	const bad = await subscribe({ arguments: { session: "private" } });
	const warnings = t.mock.method(console, "warn", () => {});
	reopen((db) => {
		db.prepare("INSERT INTO subscriptions VALUES (?, ?)").run("private-id", "malformed private body");
		// Still parseable, but not a date that status could display.
		db.prepare("UPDATE subscriptions SET body=json_set(body, '$.expires', ?) WHERE id=?").run(
			Number.MAX_SAFE_INTEGER,
			bad.id,
		);
	});
	const diagnostic = JSON.stringify(warnings.mock.calls.map((call) => call.arguments));
	assert.match(diagnostic, /invalid.*subscription/i);
	for (const value of ["private", "malformed", bad.id, delivery.secret, delivery.url])
		assert.ok(!diagnostic.includes(value));
	state.pulses.push({ id: "after", reason: "message", at: Date.now() });
	await tick();
	assert.equal(calls.length, 2);
	signed(calls[1], good.id, key);
	reopen((db) => {
		const rows = db.prepare("SELECT id FROM subscriptions").all();
		assert.deepEqual(
			rows.map((row) => row.id),
			[good.id],
		);
	});
	assert.throws(() => reopen((db) => db.exec("PRAGMA user_version=2")), /unsupported.*version/i);
});

test("catch-up advances filtered pages, pauses on a retry, and yields after five pages", async (t) => {
	const reads: number[] = [];
	const { settings, subscribe, calls, tick, reopen } = setup(t, async (_who, _session, cursor) => {
		if (!cursor) return { cursor: "0", updates: [] };
		const n = Number(cursor) + 1;
		reads.push(n);
		const id = String(n);
		return {
			cursor: id,
			more: n < 8,
			updates: [{ id, entry: id, reason: n === 2 || n === 8 ? "message" : "idle", at: Date.now() }],
		};
	});
	await subscribe();
	settings.status = 503;
	await tick();
	assert.deepEqual(reads, [1, 2]);
	settings.status = 200;
	await tick();
	assert.equal(calls[1].raw, calls[2].raw);
	await tick();
	assert.deepEqual(reads, [1, 2, 3, 4, 5, 6, 7]);
	reopen();
	await tick();
	assert.deepEqual(calls[3].body.data, { session: "s1", reason: "message", entry: "8" });
	assert.equal(reads.at(-1), 8);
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

test("owner event audit joins durable attempts and callback receipts without message or signing data", async (t) => {
	const { events, dir, subscribe, tick, settings, calls, state } = setup(t);
	await subscribe(mentions);
	const ping = (session: string, entry: string) =>
		events.mention({ people: [who.person], session, conversation: "conv1", entry });
	state.permitted = false;
	await ping("private-target", "private-entry");
	state.permitted = true;
	await ping("shared", "entry1");
	await ping("shared", "entry1");
	settings.status = 503;
	await tick();
	assert.equal(events.stats(who.person).pending, 1);
	assert.equal(events.stats(who.person).oldestAgeMs, 1000);
	settings.status = 200;
	await tick();
	assert.equal(events.stats(who.person).pending, 0);
	assert.equal(calls[1].body.eventId, calls[2].body.eventId);
	const path = join(dir, "event-activity.jsonl");
	const raw = readFileSync(path, "utf8");
	for (const sensitive of [delivery.secret, delivery.url, "private-target", "private-entry", who.name])
		assert.ok(!raw.includes(sensitive));
	if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
	const rows = raw
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.deepEqual(
		rows.map((row) => row.stage),
		[
			"dropped_access",
			"enqueued",
			"deduplicated",
			"attempt_reserved",
			"retry_scheduled",
			"attempt_reserved",
			"callback_accepted",
			"retired_confirmed",
		],
	);
	const linked = rows.filter((row) => row.eventId);
	t.diagnostic(
		`Event audit fixture: ${Buffer.byteLength(raw)} bytes total for ${rows.length} rows; ${linked.length} linked rows.`,
	);
	assert.equal(linked.length, 6);
	for (const row of linked) {
		assert.equal(row.schema, 2);
		assert.equal(row.eventId, calls[1].body.eventId);
		assert.equal(row.session, "shared");
		assert.equal(row.conversation, "conv1");
		assert.equal(row.entry, "entry1");
	}
	assert.equal(events.stats(who.person).delivery?.counts.callback_accepted, 1);
});

test("event audit failure cannot prevent callback delivery and durable retirement", async (t) => {
	const { events, dir, subscribe, tick, state, calls } = setup(t);
	mkdirSync(join(dir, "event-activity.jsonl"));
	await subscribe();
	state.pulses.push({ id: "answer", reason: "answer", at: Date.now(), entry: "1" });
	await tick();
	assert.equal(calls.length, 2);
	assert.equal(events.stats(who.person).pending, 0);
	assert.equal(events.stats(who.person).delivery?.counts.retired_confirmed, 1);
});

test("event audit preserves history and records gone, retry exhaustion, and a full queue", async (t) => {
	const { events, dir, subscribe, tick, settings } = setup(t);
	const path = join(dir, "event-activity.jsonl");
	const prior = `${" ".repeat(256 * 1024)}\n`;
	writeFileSync(path, prior, { mode: 0o600 });
	await subscribe(mentions);
	const ping = (entry: string) =>
		events.mention({ people: [who.person], session: "shared", conversation: "conv1", entry });
	for (let i = 0; i < 65; i++) await ping(String(i));
	assert.ok(readFileSync(path, "utf8").startsWith(prior));
	assert.equal(events.stats(who.person).pending, 64);
	assert.equal(events.stats(who.person).delivery?.counts.dropped_full, 1);
	settings.status = 503;
	await tick();
	await tick();
	await tick(2000);
	await tick(4000);
	assert.equal(events.stats(who.person).delivery?.counts.retired_unconfirmed, 1);
	settings.status = 410;
	await tick();
	assert.equal(events.stats(who.person).delivery?.counts.gone, 1);
	assert.equal(events.stats(who.person).delivery?.counts.dropped_gone, 62);
	assert.equal(events.stats(who.person).pending, 0);
});
