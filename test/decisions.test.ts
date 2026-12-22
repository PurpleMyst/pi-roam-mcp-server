// Private testServer only: real Inbox membership, settlement, placement and elevation boundaries.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	type PersonId,
	Question,
	Request,
	RequestInbox,
	type SessionId,
	SessionRequestWrites,
	type Static,
	until,
	Workspace,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { type PagePerson, ROOT_CONVERSATION, testModelProvider, within } from "@earendil-works/pi-roam/v1/testing";
import { AskElevation } from "@earendil-works/pi-roam/v1/worker";
import { needsAttention } from "../decisions.ts";
import { observer } from "../stream.ts";
import { fixture } from "./pi.ts";

test("the Inbox pages only my waiting requests and settles Questions as my persona, never the owner", async (t) => {
	const { server, workspace, owner, person, call } = await fixture(t);
	const client = { kind: "person", person, name: "Reviewer" } as const;
	function ask(principal: PagePerson, to: PersonId, input: Static<typeof Question.input>) {
		return server.host.root(
			async (ctx) => {
				const place = await ctx.get(Workspace, { workspace });
				assert.ok(place.raise);
				const receipt = await place.raise({ type: Question.name, input, why: "Test release", to: [to] }, ctx);
				return receipt.request;
			},
			context,
			{ principal },
		);
	}
	const first = await ask(owner, person, { question: "Any changes?" });
	const choices = ["Today", "Next week"];
	const second = await ask(owner, person, { question: "When?", choices });
	const hidden = await ask(owner, owner.person, { question: "Owner only" });
	const observer = await ask(client, owner.person, { question: "For the owner" });

	const page = await call("roam_inbox", { limit: 1 });
	assert.equal(page.requests[0].request, second);
	assert.equal(page.requests[0].can_answer, true);
	const last = await call("roam_inbox", { after: page.next });
	assert.deepEqual(
		last.requests.map((row: { request: string }) => row.request),
		[first],
	);
	assert.equal(last.next, undefined);
	const open = await call("roam_inbox", { section: "open" });
	assert.deepEqual(
		open.requests.map((row: { request: string }) => row.request),
		[observer, second, first],
	);
	assert.equal(open.requests[0].waiting_for_you, false);
	await assert.rejects(call("roam_request", { request: hidden }), /not visible/);
	await assert.rejects(call("roam_answer", { request: hidden, text: "No" }), /not visible/);
	await assert.rejects(call("roam_answer", { request: observer, text: "No" }), /not waiting/);

	const request = second;
	assert.deepEqual((await call("roam_request", { request })).choices, choices);
	await assert.rejects(call("roam_answer", { request, text: "today" }), /exact/);
	assert.equal((await call("roam_answer", { request, text: "Today" })).status, "resolved");
	await assert.rejects(call("roam_decline", { request }), /not waiting/);
	assert.deepEqual((await call("roam_request", { request })).answer, { text: "Today" });
	await server.host.root(
		async (ctx) => {
			const question = await ctx.get(Request, { request });
			assert.ok(question.read);
			const { outcome } = await question.read({}, ctx);
			assert.equal(outcome?.kind, "resolved");
			assert.equal(outcome.answers?.[0]?.person, person);
		},
		context,
		{ principal: owner },
	);
	assert.equal((await call("roam_decline", { request: first, why: "Not ready" })).status, "declined");
	assert.equal((await call("roam_request", { request: first })).decline_reason, "Not ready");
	assert.deepEqual((await call("roam_inbox")).requests, []);
	assert.equal((await call("roam_inbox", { section: "history" })).requests.length, 2);
});

test("an elevation awaiting this session admin prompts attention at its real card but cannot be decided via MCP", async (t) => {
	const { server, workspace, owner, person, call, store } = await fixture(t);
	await testModelProvider(server, { workspace, by: owner }, context);
	const { session }: { session: SessionId } = await call("roam_create", { workspace, name: "Review" });
	const who = { person, name: "Reviewer" };
	const observe = observer((await server.host.registry(ServerRuntime, context)).value);
	const baseline = await observe(who, session);
	assert.ok(baseline);
	const ownerBaseline = await observe(owner, session);
	assert.ok(ownerBaseline);
	const origin = { conversation: ROOT_CONVERSATION, toolCall: "review-1" };
	const { request } = await server.host.root(
		async (ctx) => {
			const writes = await ctx.get(SessionRequestWrites, { session });
			return writes.raise(
				{ type: AskElevation.name, input: {}, why: "Review permissions", origin, invocation: "1" },
				ctx,
			);
		},
		context,
		{ principal: { kind: "worker", session } },
	);
	const view = await call("roam_request", { request });
	assert.equal(view.waiting_for_you, true);
	assert.equal(view.can_answer, false);
	await assert.rejects(call("roam_answer", { request, text: "Allow" }), /Only native Questions/);
	await assert.rejects(call("roam_decline", { request }), /Only native Questions/);

	// Things acknowledges the entry asynchronously. Observe the Inbox, not the worker's timing.
	const entry = await server.host.root(
		async (ctx) => {
			const inbox = await ctx.get(RequestInbox, {});
			const held = await ctx.get(Request, { request });
			assert.ok(held.read);
			while (true) {
				const before = inbox.revision.value;
				const { conversation } = await held.read({}, ctx);
				if (conversation?.entry) {
					const wrong = { session, conversation: origin.conversation, entry: "0" };
					const card = { request, toolCall: origin.toolCall };
					assert.equal(await needsAttention(ctx, wrong, card), false);
					return conversation.entry;
				}
				await until(inbox.revision, (next) => next !== before, within("Request card committed", ctx));
			}
		},
		context,
		{ principal: { kind: "person", ...who } },
	);
	const replay = async (viewer: typeof who, cursor: string) => {
		const snap = await observe(viewer, session, cursor);
		assert.ok(snap, "transcript remains readable");
		return snap.updates.filter((pulse) => pulse.reason === "attention").map((pulse) => pulse.entry);
	};
	assert.deepEqual(await replay(who, baseline.cursor), [entry]);
	// An explicit session admin was addressed, not the fallback owner. Neither reader loses the session.
	assert.deepEqual(await replay(owner, ownerBaseline.cursor), []);
	await store.setRole(
		{
			workspace: session,
			party: { kind: "person", person },
			role: "viewer",
			source: { kind: "manual" },
			by: { kind: "person", person: owner.person },
		},
		context,
	);
	assert.deepEqual(await replay(who, baseline.cursor), []);
	assert.equal((await call("roam_request", { request })).waiting_for_you, false);
});
