// Private testServer only: real Inbox membership, settlement, placement and elevation boundaries.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	forbidden,
	invalid,
	Request,
	type RequestId,
	RequestInbox,
	type SessionId,
	SessionRequestWrites,
	until,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ROOT_CONVERSATION, testModelProvider, within } from "@earendil-works/pi-roam/v1/testing";
import { AskElevation } from "@earendil-works/pi-roam/v1/worker";
import { decisionTools, needsAttention } from "../decisions.ts";
import { observer } from "../stream.ts";
import { type Call, ToolError } from "../tools.ts";
import { connectTo, fixture } from "./pi.ts";

test("refused Inbox holds and pages are safe tool errors, not ambiguous failures", async () => {
	const list = decisionTools.find(({ name }) => name === "roam.request.list");
	assert.ok(list);
	// A live 1.11 person always gets the Inbox and its cursor is just a lexical bound.
	const denied = () => Promise.reject(forbidden("private denial"));
	const badCursor = () => Promise.reject(invalid("args", "private cursor"));
	const pages = async () => ({ actionablePage: denied, page: badCursor });
	for (const [section, get] of [
		["waiting", denied],
		["waiting", pages],
		["history", pages],
	] as const) {
		const call = { ctx: { get } } as unknown as Call;
		await assert.rejects(
			list.run({ section, after: "last" }, call),
			(error) => error instanceof ToolError && /Inbox/.test(error.message) && !error.message.includes("private"),
		);
	}
});

test("two clients find people, ask once per key and settle only their own waiting Questions", async (t) => {
	const { server, workspace, person, call, store } = await fixture(t);
	const author = await connectTo(server, "author", "Réviewer Two");
	const query = { workspace, query: "revi", limit: 1 };
	const directory = await author.call("roam.person.list", query);
	assert.deepEqual(directory, {
		people: [{ person, name: "Reviewer", role: "editor", owner: false, elevation: null }],
		total: 2,
		next_offset: 1,
	});
	assert.deepEqual(await author.call("roam.person.list", { ...query, offset: directory.next_offset }), {
		people: [{ person: author.person, name: "Réviewer Two", role: "editor", owner: false, elevation: null }],
		total: 2,
	});

	const base = { workspace, to: [directory.people[0].person], why: "Test release" };
	const { request: first } = await author.call("roam.request.ask", {
		...base,
		question: "Any changes?",
		request_id: "notes",
	});
	const ask = {
		...base,
		to: [...base.to, author.person],
		question: "When?",
		choices: ["Today", "Next week".padEnd(400, "!")],
		request_id: "date",
	};
	const { request }: { request: RequestId } = await author.call("roam.request.ask", ask);
	assert.deepEqual(await author.call("roam.request.ask", ask), { request, status: "open" });
	const { request: hidden } = await author.call("roam.request.ask", {
		...ask,
		to: [author.person],
		request_id: "private",
	});
	// Even misusing a retained key with a larger audience cannot add the reviewer.
	assert.deepEqual(await author.call("roam.request.ask", { ...ask, request_id: "private" }), {
		request: hidden,
		status: "open",
	});
	// The same key from another person is a different question; asking alone grants no answer rights.
	const { request: observer } = await call("roam.request.ask", { ...ask, to: [author.person] });

	const page = await call("roam.request.list", { limit: 1 });
	assert.equal(page.requests[0].request, request);
	assert.equal(page.requests[0].can_answer, true);
	assert.equal(page.requests[0].question, ask.question);
	assert.deepEqual(page.requests[0].choices, ask.choices);
	const last = await call("roam.request.list", { after: page.next });
	assert.deepEqual(
		last.requests.map((row: { request: string }) => row.request),
		[first],
	);
	assert.equal(last.next, undefined);
	const open = await call("roam.request.list", { section: "open" });
	assert.deepEqual(
		open.requests.map((row: { request: string }) => row.request),
		[observer, request, first],
	);
	assert.equal(open.requests[0].waiting_for_you, false);
	assert.equal(open.requests[0].can_withdraw, true);
	await assert.rejects(call("roam.request.read", { request: hidden }), /not visible/);
	await assert.rejects(call("roam.request.answer", { request: hidden, text: "No" }), /not visible/);
	await assert.rejects(call("roam.request.withdraw", { request: hidden }), /not visible/);
	await assert.rejects(call("roam.request.answer", { request: observer, text: "No" }), /not waiting/);

	const view = await call("roam.request.read", { request });
	assert.equal(view.asker, "Réviewer Two");
	assert.equal(view.question, ask.question);
	assert.equal(view.why, ask.why);
	assert.deepEqual(view.choices, ask.choices);
	assert.equal(view.eligible, 2);
	assert.equal(view.can_withdraw, false);
	assert.equal((await author.call("roam.request.read", { request })).can_answer, true);
	await assert.rejects(call("roam.request.answer", { request, text: "today" }), /exact/);
	assert.equal((await call("roam.request.answer", { request, text: "Today" })).status, "resolved");
	await assert.rejects(author.call("roam.request.decline", { request }), /not waiting/);
	assert.deepEqual(await author.call("roam.request.ask", ask), { request, status: "resolved" });
	await store.renamePerson({ person, name: "Renamed reviewer" }, context);
	const resolved = await author.call("roam.request.read", { request });
	assert.deepEqual(resolved.answer, { text: "Today" });
	assert.equal(resolved.answered, 1);
	assert.equal(resolved.your_answer, undefined);
	assert.equal(resolved.answers[0].name, "Renamed reviewer");
	assert.equal(resolved.outcome_answers[0].name, "Reviewer");
	assert.deepEqual((await call("roam.request.read", { request })).your_answer, resolved.answer);
	await server.host.root(
		async (ctx) => {
			const question = await ctx.get(Request, { request });
			assert.ok(question.read);
			const { outcome, answers } = await question.read({}, ctx);
			assert.equal(outcome?.kind, "resolved");
			assert.equal(outcome.answers?.[0]?.person, person);
			assert.deepEqual(resolved.answers, answers);
			assert.deepEqual(resolved.outcome_answers, outcome.answers);
		},
		context,
		{ principal: { kind: "person", person: author.person, name: "Réviewer Two" } },
	);
	await assert.rejects(call("roam.request.answer", { request: first, text: "   " }), /Invalid arguments/);
	assert.equal((await call("roam.request.decline", { request: first, why: "Not ready" })).status, "declined");
	const declined = await call("roam.request.read", { request: first });
	assert.equal(declined.decline_reason, "Not ready");
	assert.equal(declined.declined, 1);
	assert.equal(declined.you_declined, true);
	assert.equal(declined.declined_by, person);
	assert.equal(declined.declined_by_name, "Renamed reviewer");
	assert.equal(declined.answers[0].answer, null);
	assert.deepEqual((await call("roam.request.list")).requests, []);
	const history = await call("roam.request.list", { section: "history" });
	assert.equal(history.requests.length, 2);
	assert.equal(history.requests[0].answers, undefined);
});

test("only the asker can withdraw an open Question; owner fallback depends on native roles", async (t) => {
	const { server, workspace, owner, store, call } = await fixture(t);
	const peer = await connectTo(server, "peer", "Other person");
	const people = await call("roam.person.list", { workspace });
	assert.equal(people.people.find((row: { person: string }) => row.person === owner.person)?.owner, true);
	const ask = {
		workspace,
		to: [owner.person, peer.person],
		question: "Which date?",
		why: "Release",
		request_id: "date",
	};
	// Global lists the owner's automatic Admin role. A maker row on the child lets this same pair receive a Question.
	await assert.rejects(call("roam.request.ask", ask), /owner separately/i);
	assert.deepEqual((await peer.call("roam.request.list")).requests, []);
	const child = await store.makeWorkspace(
		{
			workspace,
			name: "Review",
			kind: SessionWorkspace.name,
			input: {},
			by: { kind: "person", person: owner.person },
		},
		context,
	);
	const { request } = await call("roam.request.ask", { ...ask, workspace: child });
	assert.equal((await call("roam.request.read", { request })).can_withdraw, true);
	await assert.rejects(peer.call("roam.request.withdraw", { request }), /cannot withdraw/i);
	assert.deepEqual(await call("roam.request.withdraw", { request }), { request, status: "closed" });
	const closed = await peer.call("roam.request.read", { request });
	assert.equal(closed.closed_reason, "withdrawn");
	assert.equal((await call("roam.request.read", { request })).can_withdraw, false);
	await assert.rejects(call("roam.request.withdraw", { request }), /cannot withdraw/i);
	await assert.rejects(peer.call("roam.request.answer", { request, text: "Tomorrow" }), /not waiting/);
});

test("Questions reject hidden recipients, invalid forms and lost access without revealing membership", async (t) => {
	const { server, workspace, person, call, owner, store } = await fixture(t);
	const peer = await connectTo(server, "peer", "Other person");
	const by = { kind: "person", person: owner.person } as const;
	const source = { kind: "manual" } as const;
	const session = await store.makeWorkspace(
		{ workspace, name: "Planning", kind: SessionWorkspace.name, input: {}, by },
		context,
	);
	const group = await store.makeGroup({ name: "Reviewer group", managedBy: { kind: "people" } }, context);
	const member = await store.createPerson({ name: "Reviewer in group", madeBy: source }, context);
	await store.addToGroup({ group, person: member, source }, context);
	await store.setRole(
		{ workspace: session, party: { kind: "group", group }, role: "participant", source, by },
		context,
	);
	assert.deepEqual(await call("roam.person.list", { workspace: session, query: "review" }), {
		people: [{ person, name: "Reviewer", role: "editor", owner: false, elevation: null }],
		total: 1,
	});

	const ask = { workspace: session, to: [peer.person], question: "When?", why: "Release", request_id: "date" };
	for (const invalid of [
		{ by },
		{ to: undefined },
		{ to: [] },
		{ choices: ["Only"] },
		{ why: " " },
		{ request_id: "" },
	])
		await assert.rejects(call("roam.request.ask", { ...ask, ...invalid }), /Invalid arguments/);
	await assert.rejects(call("roam.request.ask", { ...ask, choices: ["A", "A"] }), /distinct/);
	const denied = { message: "Cannot ask here. Check workspace access and recipients." };
	for (const recipient of [group, member, "unknown"])
		await assert.rejects(call("roam.request.ask", { ...ask, to: [peer.person, recipient] }), denied);
	assert.deepEqual((await peer.call("roam.request.list")).requests, []);

	const setRole = (role: "participant" | "viewer" | "none") =>
		store.setRole({ workspace: session, party: { kind: "person", person: peer.person }, role, source, by }, context);
	await setRole("participant");
	const { request } = await call("roam.request.ask", ask);
	await setRole("viewer");
	await assert.rejects(peer.call("roam.request.answer", { request, text: "Today" }), /not waiting/);
	await assert.rejects(call("roam.request.ask", { ...ask, request_id: "new" }), denied);
	await assert.rejects(peer.call("roam.request.ask", { ...ask, to: [person] }), denied);
	await setRole("none");
	for (const workspace of [session, "missing"]) {
		await assert.rejects(peer.call("roam.person.list", { workspace }), {
			message: "Workspace unavailable or not permitted.",
		});
		await assert.rejects(peer.call("roam.request.ask", { ...ask, workspace, to: [person] }), denied);
	}
});

test("an elevation awaiting this session admin prompts attention at its real card but cannot be decided via MCP", async (t) => {
	const { server, workspace, owner, person, call, store } = await fixture(t);
	await testModelProvider(server, { workspace, by: owner }, context);
	const { session }: { session: SessionId } = await call("roam.session.create", { workspace, name: "Review" });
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
	const view = await call("roam.request.read", { request });
	assert.equal(view.waiting_for_you, true);
	assert.equal(view.can_answer, false);
	assert.equal(view.can_withdraw, false);
	assert.equal(view.answers, undefined);
	assert.equal((await call("roam.request.list")).requests[0].question, undefined);
	await assert.rejects(call("roam.request.answer", { request, text: "Allow" }), /Only native Questions/);
	await assert.rejects(call("roam.request.decline", { request }), /Only native Questions/);
	await assert.rejects(call("roam.request.withdraw", { request }), /cannot withdraw/i);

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
	assert.equal((await call("roam.request.read", { request })).waiting_for_you, false);
});
