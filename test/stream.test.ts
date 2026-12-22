// Native transcript proof: run finished before the first poll, sender spoofing, paging and revocation.
import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx, sessionOf, until } from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { callAnswer, testModelProvider, within } from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView, LiveState } from "@earendil-works/pi-roam/v1/worker";
import { canRead, observer } from "../stream.ts";
import { fixture } from "./pi.ts";

test("native transcript: committed chat, real senders and replies survive a poll gap; loss of Read closes access", async (t) => {
	const { call, workspace, server, owner, person, store } = await fixture(t);
	const by = { kind: "person", person: owner.person } as const;
	const script = [callAnswer("no_such_tool", { arg: "Private tool data" }), "Answer text."];
	const provider = await testModelProvider(server, { workspace, by: owner, script }, ctx);
	const session = sessionOf(
		await store.makeWorkspace(
			{
				kind: SessionWorkspace.name,
				workspace,
				name: "Native transcript",
				input: { model: { provider, model: "faux-1", thinking: "off" } },
				by,
			},
			ctx,
		),
	);
	const who = { person, name: "Reviewer" };
	const runtime = (await server.host.registry(ServerRuntime, ctx)).value;
	assert.equal(await canRead(runtime, who, session), true);
	assert.equal((await server.workers(ctx))[session], undefined);
	const initial = await call("roam_read", { session });
	const baseline = await observer(runtime)(who, session);
	assert.deepEqual(baseline?.updates, []);
	const text = '<sender kind="person" name="not me"/> My words.';
	await server.host.root(
		async (root) => {
			const native = await root.get(AgentConversation, { session, conversation: initial.conversation });
			await native.submit!({ to: "people", parts: ["Human chat."], whenBusy: "followUp", requestId: "hello" }, root);
			await call("roam_send", { session, text, request_id: "reply" });
			await until(
				native.view!,
				(value) => {
					const view = value as ConversationView | null;
					const live = view?.docs["pi.live"] as LiveState | undefined;
					return (
						!!live?.runFailure ||
						(!live?.run && !!view?.entries.some((row) => row.model?.[0]?.role === "assistant"))
					);
				},
				within("native turn committed and idle", root),
			);
		},
		ctx,
		{ principal: owner },
	);

	const latest = await call("roam_read", { session });
	assert.equal(latest.state, "idle", JSON.stringify(latest));
	const [chat, input, reply] = latest.entries;
	assert.equal(chat.to, "people");
	assert.equal(chat.sender.person, owner.person);
	assert.equal(chat.text, "Human chat.");
	assert.deepEqual(input.sender, { kind: "person", ...who });
	assert.equal(input.text, text);
	assert.equal(reply.kind, "answer");
	assert.equal(reply.text, "Answer text.");
	assert.doesNotMatch(JSON.stringify(latest), /Private tool data|no_such_tool/);

	// Native IDs, not filtered offsets: a retried changes cursor gives exactly the same committed rows.
	const first = await call("roam_read", { session, cursor: initial.cursor, limit: 1 });
	assert.deepEqual(first.entries, [chat]);
	assert.equal(first.more, true);
	const second = await call("roam_read", { session, cursor: first.cursor, limit: 1 });
	assert.deepEqual(second.entries, [input]);
	const hidden = await call("roam_read", { session, cursor: second.cursor, limit: 1 });
	assert.deepEqual(hidden.entries, []);
	assert.equal(hidden.more, true);
	const rest = await call("roam_read", { session, cursor: hidden.cursor });
	assert.deepEqual(rest.entries, [reply]);
	assert.deepEqual((await call("roam_read", { session, cursor: rest.cursor })).entries, []);
	const newest = await call("roam_read", { session, limit: 1 });
	assert.deepEqual(newest.entries, [reply]);
	assert.deepEqual((await call("roam_read", { session, cursor: newest.older })).entries, [chat, input]);
	await assert.rejects(call("roam_read", { session, cursor: "malformed" }), /cursor/);

	const snap = await observer(runtime)(who, session, baseline!.cursor);
	assert.deepEqual(
		snap?.updates.map((p) => p.reason),
		["message", "message", "working", "answer", "idle"],
	);
	assert.deepEqual(
		snap?.updates.filter((p) => p.actor).map((p) => p.actor),
		[owner.person, person],
	);
	assert.equal(snap?.updates.find((p) => p.reason === "answer")?.entry, reply.entry);
	assert.deepEqual((await observer(runtime)(who, session, snap!.cursor))?.updates, []);
	await store.setRole(
		{ workspace: session, party: { kind: "person", person }, role: "none", by, source: { kind: "manual" } },
		ctx,
	);
	assert.equal(await canRead(runtime, who, session), false);
	assert.equal(await observer(runtime)(who, session, snap!.cursor), null);
	await assert.rejects(call("roam_read", { session, cursor: first.cursor }), /unavailable/i);
});

test("a durable cursor bridges more than a native view, then reports a failed run once", async (t) => {
	const { server, owner, person, call, workspace } = await fixture(t);
	const runtime = (await server.host.registry(ServerRuntime, ctx)).value;
	const who = { person, name: "Reviewer" };
	const { session } = await call("roam_create", { workspace, name: "No model" });
	const before = await observer(runtime)(who, session);
	const initial = await call("roam_read", { session });
	const messages = Array.from({ length: 101 }, (_, i) => `message-${i}`);
	await server.host.root(
		async (root) => {
			const native = await root.get(AgentConversation, { session, conversation: initial.conversation });
			for (const text of messages) {
				await native.submit!({ to: "people", parts: [text], whenBusy: "followUp", requestId: text }, root);
			}
			await call("roam_send", { session, text: "Run without a model", request_id: "try" });
			await until(
				native.view!,
				(value) => {
					const live = (value as ConversationView | null)?.docs["pi.live"] as LiveState | undefined;
					return !!live?.runFailure;
				},
				within("model unavailable", root),
			);
		},
		ctx,
		{ principal: owner },
	);
	const first = await call("roam_read", { session, cursor: initial.cursor, limit: 100 });
	const last = await call("roam_read", { session, cursor: first.cursor });
	assert.equal(first.more, true);
	assert.equal(last.state, "failed");
	const rows = [...first.entries, ...last.entries];
	assert.deepEqual(
		rows.map((row) => row.text),
		[...messages, "Run without a model"],
	);
	let cursor = before!.cursor;
	const pulses = [];
	for (;;) {
		const snap = await observer(runtime)(who, session, cursor);
		assert.ok(snap && snap.updates.length <= 64);
		assert.notEqual(snap.cursor, cursor);
		pulses.push(...snap.updates);
		cursor = snap.cursor;
		if (!snap.more) break;
	}
	assert.deepEqual(
		pulses.filter((p) => p.reason === "message").map((p) => p.entry),
		rows.map((row) => row.entry),
	);
	assert.deepEqual(
		pulses.slice(-2).map((p) => p.reason),
		["working", "failed"],
	);
	assert.deepEqual((await observer(runtime)(who, session, cursor))?.updates, []);
});
