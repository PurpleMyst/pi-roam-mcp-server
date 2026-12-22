import assert from "node:assert/strict";
import test from "node:test";
import { AssistantEntry, BACKGROUND_CONTEXT as ctx, sessionOf, until } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { testModelProvider, within } from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView, LiveState } from "@earendil-works/pi-roam/v1/worker";
import { fixture } from "./pi.ts";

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
	const first = await call("roam_workspaces", { limit: 1 });
	assert.equal(first.total, 2);
	await assert.rejects(call("roam_create", { workspace: hidden, name: "Not allowed" }), /unavailable/);
	assert.equal(first.workspaces[0].workspace, workspace);
	assert.equal(first.workspaces[0].name, "Global");
	const next = await call("roam_workspaces", { offset: first.next_offset });
	assert.equal(next.workspaces[0].workspace, project);
	const { session } = await call("roam_create", { workspace: project, name: "Review" });
	const inspected = await call("roam_inspect", { session });
	assert.deepEqual(inspected.model, model);
	assert.equal(inspected.location.folder, server.home);
	assert.equal(inspected.status, "idle");
	await call("roam_rename", { session, name: "Résumé review" });
	const listed = await call("roam_sessions", { query: "resu rev" });
	assert.equal(listed.sessions[0].session, session);
	assert.equal(listed.sessions[0].workspace, project);
	await assert.rejects(call("roam_rename", { session: project, name: "Not a session" }));
	assert.equal((await store.workspace(project, ctx))?.name, "Résumé");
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
	const chat = { session, text: "A note for the team", mode: "chat", request_id: "note" };
	const { conversation } = await call("roam_send", chat);
	await call("roam_send", chat);
	const before = await call("roam_read", { session });
	assert.equal(before.state, "idle");
	assert.equal(before.entries.length, 1);
	assert.equal(before.entries[0].to, "people");
	assert.equal(before.entries[0].sender.person, person);
	const ask = { session, conversation, text: "Please check", request_id: "ask" };
	await call("roam_send", ask);
	await call("roam_send", ask);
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
	await assert.rejects(call("roam_stop", { session, conversation: "999" }), /main conversation/);
	await call("roam_stop", { session, conversation });
});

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
	assert.equal((await call("roam_sessions", { workspace })).sessions[0].session, session);
	assert.deepEqual((await call("roam_inspect", { session })).can, { send: false, stop: false, rename: false });
	await assert.rejects(call("roam_send", { session, text: "Change it", mode: "steer", request_id: "x" }));
	await assert.rejects(call("roam_stop", { session }));
	await assert.rejects(call("roam_rename", { session, name: "Mine" }));
	await role("none");
	assert.equal((await call("roam_sessions")).total, 0);
	await assert.rejects(call("roam_inspect", { session }), /unavailable/);
});
