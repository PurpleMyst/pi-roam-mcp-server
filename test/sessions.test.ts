import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
	AssistantEntry,
	CompactionEntry,
	BACKGROUND_CONTEXT as ctx,
	sessionOf,
	until,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { callerKey, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ids, testModelProvider, within } from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView, LiveState } from "@earendil-works/pi-roam/v1/worker";
import { connectTo, fixture } from "./pi.ts";

test("discover Global and a project; create with the project's defaults without waking its worker", async (t) => {
	const { server, store, call, workspace, owner } = await fixture(t);
	const provider = await testModelProvider(server, { workspace, by: owner }, ctx);
	const model = { provider, model: "faux-1", thinking: "off" };
	const project = await store.makeWorkspace(
		{
			workspace,
			name: "Résumé",
			kind: Project.name,
			input: { model, folder: server.home },
			by: { kind: "person", person: owner.person },
		},
		ctx,
	);
	const hidden = await store.makeWorkspace(
		{
			workspace,
			name: "Private",
			kind: Project.name,
			input: { folder: server.home, private: true },
			by: { kind: "person", person: owner.person },
		},
		ctx,
	);
	const first = await call("roam.workspace.list", { limit: 1 });
	assert.equal(first.total, 2);
	await assert.rejects(call("roam.session.create", { workspace: hidden, name: "Not allowed" }), /unavailable/);
	assert.equal(first.workspaces[0].workspace, workspace);
	assert.equal(first.workspaces[0].name, "Global");
	assert.equal((await call("roam.workspace.inspect", { workspace })).name, first.workspaces[0].name);
	const next = await call("roam.workspace.list", { offset: first.next_offset });
	assert.equal(next.workspaces[0].workspace, project);
	const { session, conversation } = await call("roam.session.create", { workspace: project, name: "Review" });
	const inspected = await call("roam.session.inspect", { session });
	assert.equal(conversation, inspected.conversation);
	assert.deepEqual(inspected.model, model);
	assert.equal(inspected.location.folder, server.home);
	assert.equal(inspected.status, "idle");
	await call("roam.workspace.rename", { workspace: session, name: "Résumé review" });
	const listed = await call("roam.session.list", { query: "resu rev" });
	assert.equal(listed.sessions[0].session, session);
	assert.equal(listed.sessions[0].workspace, project);
	await call("roam.workspace.rename", { workspace: project, name: "Renamed project" });
	assert.equal((await store.workspace(project, ctx))?.name, "Renamed project");
	await assert.rejects(call("roam.workspace.rename", { workspace, name: "Not Global" }));
	assert.equal((await server.workers(ctx))[session], undefined);
});

test("create and configure the intended model and machine without a bootstrap turn", async (t) => {
	const { server, call, workspace, owner } = await fixture(t);
	const other = await connectTo(server, "peer", "Other editor");
	const provider = await testModelProvider(server, { workspace, by: owner }, ctx);
	const preset = { provider, model: "faux-1", thinking: "off" };
	const chosen = { provider, model: "faux-thinking", thinking: "max" };
	const project = await call("roam.project.create", {
		workspace,
		name: "Private",
		folder: server.home,
		model: preset,
		private: true,
	});
	assert.equal((await other.call("roam.workspace.list")).total, 1);
	const inherited = await call("roam.session.create", { ...project, name: "Inherited" });
	const { model, location } = await call("roam.session.inspect", { session: inherited.session });
	assert.deepEqual(model, preset);
	const folder = join(server.home, "recovery");
	await mkdir(folder);
	const override = { machine: location.machine, folder };
	const { session } = await call("roam.session.create", {
		workspace,
		name: "Recovery",
		shared: false,
		model: chosen,
		location: { kind: "folder", location: override },
	});
	const inspect = () => call("roam.session.inspect", { session });
	const created = await inspect();
	assert.deepEqual(created.model, chosen);
	assert.deepEqual(created.location, override);
	assert.equal(created.private, true);
	await assert.rejects(other.call("roam.session.inspect", { session }), /unavailable/);
	const at = { session, conversation: created.conversation };
	const configure = (fields: Record<string, unknown>) => call("roam.session.configure", { ...at, ...fields });
	await assert.rejects(configure({ model: preset, location }), /exactly one/);
	await assert.rejects(configure({ conversation: "999", location }), /main conversation/);
	const missing = { ...chosen, model: "not-offered" };
	await assert.rejects(configure({ model: missing }), /refused/);
	assert.deepEqual((await inspect()).model, chosen);
	assert.deepEqual((await inspect()).location, override);
	await configure({ model: preset });
	await configure({ location });
	assert.deepEqual((await inspect()).model, preset);
	assert.deepEqual((await inspect()).location, location);
	await configure({ location: null });
	assert.equal((await inspect()).location, null);
	await configure({ model: null });
	assert.equal((await inspect()).model, null);
	// At creation null requests scratch, even under a folder default. Unlike configure, it does not clear.
	const none = await call("roam.session.create", {
		...project,
		name: "Unset",
		model: null,
		location: null,
		shared: true,
	});
	const unset = await call("roam.session.inspect", { session: none.session });
	assert.equal(unset.model, null);
	assert.equal(unset.private, false);
	assert.equal(unset.location.machine, location.machine);
	assert.notEqual(unset.location.folder, server.home);
	const scratch = await call("roam.session.create", {
		...project,
		name: "Scratch",
		location: { kind: "scratch", machine: location.machine },
	});
	const separate = await call("roam.session.inspect", { session: scratch.session });
	assert.notEqual(separate.location.folder, unset.location.folder);
	assert.notEqual(separate.location.folder, server.home);
	const invalid = { ...project, name: "Rejected", model: missing };
	await assert.rejects(call("roam.session.create", invalid), /refused/);
	await assert.rejects(
		call("roam.session.create", { ...invalid, model: { ...chosen, acting_as: "owner" } }),
		/Invalid arguments/,
	);
	assert.equal((await call("roam.session.list", { query: "Rejected" })).total, 0);
	assert.equal((await server.workers(ctx))[session], undefined);
});

test("chat and agent retries preserve the person and place one native message per request", async (t) => {
	const { server, call, workspace, owner, person, store } = await fixture(t);
	const provider = await testModelProvider(server, { workspace, by: owner, script: ["reply"] }, ctx);
	const session = await store.makeWorkspace(
		{
			workspace,
			name: "Team",
			kind: SessionWorkspace.name,
			by: { kind: "person", person: owner.person },
			input: { model: { provider, model: "faux-1", thinking: "off" } },
		},
		ctx,
	);
	const chat = { session, text: "A note for the team", mode: "chat", request_id: "n".repeat(191) };
	await assert.rejects(call("roam.conversation.send", { ...chat, request_id: "n".repeat(192) }), /Invalid arguments/);
	await assert.rejects(call("roam.conversation.send", { ...chat, conversation: "999" }), /main conversation/);
	const { conversation } = await call("roam.conversation.send", chat);
	await call("roam.conversation.send", chat);
	const before = await call("roam.conversation.read", { session });
	assert.equal(before.state, "idle");
	assert.equal(before.entries.length, 1);
	assert.equal(before.entries[0].to, "people");
	assert.equal(before.entries[0].sender.person, person);
	const ask = { session, conversation, text: "Please check", request_id: "ask" };
	await call("roam.conversation.send", ask);
	await call("roam.conversation.send", ask);
	// A mode change is NOT a valid retry. Roam 1.11 rejects chat -> agent, but silently
	// deduplicates agent -> chat. Neither should post twice or claim a new delivery.
	await assert.rejects(call("roam.conversation.send", { ...chat, conversation, mode: "queue" }), /request_id/i);
	const reused = await call("roam.conversation.send", { ...ask, mode: "chat", text: "Should not post" });
	assert.equal(reused.accepted, true);
	assert.equal(reused.accepted_for, "request_id");
	assert.equal(reused.delivery, "new_or_duplicate");
	assert.match(reused.note, /never retry with a new key/i);
	// Inspect the native worker as a different participant: the submitter must not be a plugin or an owner.
	const view = await server.host.root(
		async (root) => {
			const feed = await root.get(AgentConversation, { session: sessionOf(session), conversation });
			return (await until(
				feed.view!,
				(value) => {
					const view = value as ConversationView | null;
					const live = view?.docs["pi.live"] as LiveState | undefined;
					return !!live?.runFailure || (!live?.run && !!view?.entries.some(AssistantEntry.is));
				},
				root,
			)) as ConversationView;
		},
		within("the model's answer", ctx),
		{ principal: owner },
	);
	assert.ok(view.entries.some(AssistantEntry.is));
	assert.deepEqual(view.entries.map(inputAuthor).filter(Boolean), [{ kind: "person", person, name: "Reviewer" }]);
	assert.deepEqual(
		(await call("roam.conversation.read", { session })).entries.map((row: { text: string }) => row.text),
		[chat.text, ask.text, "reply"],
	);
	await assert.rejects(call("roam.conversation.stop", { session, conversation: "999" }), /main conversation/);
	await call("roam.conversation.stop", { session, conversation });
});

test("inspect follows registered and archived agents without waking; an invalid native main refuses send and stop", async (t) => {
	const { server, call, workspace, owner } = await fixture(t);
	const { session } = await call("roam.session.create", { workspace, name: "Agents" });
	const thing = await server.host.root(
		async (root) => {
			const access = await root.get(SessionAccess, { session, callerKey: callerKey(owner) });
			return access.answer.value!.agentThing;
		},
		ctx,
		{ principal: owner },
	);
	const conversation = ids.conversation("2");
	await server.host.root(
		async (root) => {
			const agent = await root.get(AgentKind.contract, { workspace: session, thing });
			await agent.addAgent!({ conversation, name: "Scout", forkedAt: ids.entry(1) }, root);
		},
		ctx,
		{ principal: { kind: "worker", session } },
	);
	const inspect = () => call("roam.session.inspect", { session });
	const before = await inspect();
	assert.deepEqual(before.subagents, [
		{
			conversation,
			name: "Scout",
			forked: true,
			status: "idle",
			last_activity_at: null,
			location: null,
			model: null,
		},
	]);
	await server.host.root(
		async (root) => {
			const agent = await root.get(AgentKind.contract, { workspace: session, thing });
			await agent.archiveAgent!({ conversation, archived: true }, root);
			// Configure can name an unreported main which the worker does not have.
			await agent.setMain!({ conversation: ids.conversation("3") }, root);
		},
		ctx,
		{ principal: owner },
	);
	const after = await inspect();
	assert.deepEqual(after.subagents, []);
	assert.deepEqual(after.archived_subagents, before.subagents);
	assert.equal((await server.workers(ctx))[session], undefined);
	const at = { session, conversation: after.conversation };
	await assert.rejects(
		call("roam.conversation.send", { ...at, text: "test", request_id: "not-sent" }),
		/send.*refused/i,
	);
	await assert.rejects(call("roam.conversation.stop", at), /stop.*refused/i);
});

test("compact uses the inspected main, not a slash-command message, and never returns the summary", async (t) => {
	const { server, call, workspace, owner } = await fixture(t);
	const provider = await testModelProvider(
		server,
		{ workspace, by: owner, script: ["first", "second", "Summary only"] },
		ctx,
	);
	const { session } = await call("roam.session.create", {
		workspace,
		name: "Long",
		model: { provider, model: "faux-1", thinking: "off" },
	});
	const { conversation } = await call("roam.session.inspect", { session });
	const target = { session, conversation };
	await assert.rejects(call("roam.conversation.compact", { session, conversation: "999" }), /main conversation/);
	assert.equal((await server.workers(ctx))[session], undefined);
	await assert.rejects(call("roam.conversation.compact", target), /Cannot compact/);
	await server.host.root(
		async (root) => {
			const feed = await root.get(AgentConversation, { session: sessionOf(session), conversation });
			async function waitFor(match: (view: ConversationView) => boolean) {
				await until(
					feed.view!,
					(state) => {
						const view = state as ConversationView | null;
						return !!view && match(view);
					},
					root,
				);
			}
			// Leave enough context after the first exchange for Roam to select a cut.
			for (const [index, text] of ["hello", "x".repeat(90000)].entries()) {
				await call("roam.conversation.send", { ...target, request_id: String(index), text });
				await waitFor(
					(view) =>
						view.entries.filter(AssistantEntry.is).length === index + 1 &&
						!(view.docs["pi.live"] as LiveState)?.run,
				);
			}
			const receipt = await call("roam.conversation.compact", { ...target, instructions: "Remember the greeting" });
			assert.deepEqual(receipt, { ...target, task_finished: true });
			await waitFor((view) => view.entries.some(CompactionEntry.is));
		},
		within("manual compaction", ctx),
		{ principal: owner },
	);
	const { entries } = await call("roam.conversation.read", { ...target, limit: 1 });
	assert.equal(entries[0].kind, "compaction");
	assert.doesNotMatch(JSON.stringify(entries), /Summary only|Remember the greeting/);
});

const getMode = "roam.conversation.persistent_get";
const setMode = "roam.conversation.persistent_set";

test("Persistent fails promptly without either optional plugin", async (t) => {
	const { call, workspace } = await fixture(t);
	const { session, conversation } = await call("roam.session.create", { workspace, name: "Stock Pi" });
	await assert.rejects(call(getMode, { session, conversation }), /Persistent unavailable/);
});

// Exercise installed Persistent providers only in the disposable Pi with a fake model.
test(
	"Persistent follows the native worker and rejects unavailable models",
	{ skip: !process.env.PRMS_PCC || !process.env.PRMS_PCP },
	async (t) => {
		const { server, call, workspace, owner } = await fixture(t, [process.env.PRMS_PCC!, process.env.PRMS_PCP!]);
		const provider = await testModelProvider(server, { workspace, by: owner }, ctx);
		const { session, conversation } = await call("roam.session.create", {
			workspace,
			name: "Persistent",
			model: { provider, model: "faux-1", thinking: "off" },
		});
		const at = { session, conversation };
		await assert.rejects(call(setMode, { ...at, conversation: "999", enabled: true }), /main conversation/);
		await assert.rejects(call(setMode, { ...at, enabled: "false" }));
		assert.equal((await call(getMode, at)).enabled, false);
		for (const enabled of [true, false]) {
			await call(setMode, { ...at, enabled });
			assert.equal((await call(getMode, at)).enabled, enabled);
		}
		await call("roam.session.configure", { ...at, model: null });
		await assert.rejects(call(setMode, { ...at, enabled: true }), /unavailable|refused/);
	},
);

test("roles restrict session discovery and actions even when the caller knows the IDs", async (t) => {
	const { call, workspace, store, person, owner } = await fixture(t);
	const by = { kind: "person", person: owner.person } as const;
	const session = await store.makeWorkspace(
		{ workspace, name: "Design", kind: SessionWorkspace.name, input: {}, by },
		ctx,
	);
	const role = (role: "viewer" | "none") =>
		store.setRole(
			{ workspace: session, party: { kind: "person", person }, role, by, source: { kind: "manual" } },
			ctx,
		);
	await role("viewer");
	assert.equal((await call("roam.session.list", { workspace })).sessions[0].session, session);
	const { conversation, can } = await call("roam.session.inspect", { session });
	assert.deepEqual(can, { send: false, stop: false, rename: false, configure: false });
	await assert.rejects(call(setMode, { session, conversation, enabled: true }), /Send required/);
	await assert.rejects(call("roam.session.configure", { session, conversation, model: null }), /Configure/);
	await assert.rejects(call("roam.conversation.compact", { session, conversation }), /configure/);
	await assert.rejects(call("roam.conversation.send", { session, text: "Change it", mode: "steer", request_id: "x" }));
	await assert.rejects(call("roam.conversation.stop", { session }));
	await assert.rejects(call("roam.workspace.rename", { workspace: session, name: "Mine" }), /rename/i);
	await role("none");
	await assert.rejects(call(getMode, { session, conversation }), /unavailable/);
	assert.equal((await call("roam.session.list")).total, 0);
	await assert.rejects(call("roam.session.inspect", { session }), /unavailable/);
});
