import assert from "node:assert/strict";
import test from "node:test";
import {
	BACKGROUND_CONTEXT as ctx,
	Question,
	type Role,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { testModelProvider } from "@earendil-works/pi-roam/v1/testing";
import { fixture } from "./pi.ts";

type Pi = Awaited<ReturnType<typeof fixture>>;

function project({ workspace, owner, server, store }: Pi, name: string, hidden = false) {
	return store.makeWorkspace(
		{
			workspace,
			name,
			kind: Project.name,
			input: { folder: server.home, private: hidden },
			by: { kind: "person", person: owner.person },
		},
		ctx,
	);
}

function grant({ store, owner, person }: Pi, workspace: WorkspaceId, role: Role) {
	return store.setRole(
		{
			workspace,
			party: { kind: "person", person },
			role,
			source: { kind: "manual" },
			by: { kind: "person", person: owner.person },
		},
		ctx,
	);
}

test("archive closes reads and requests; restore direct rows, preview losses and move the same session", async (t) => {
	const pi = await fixture(t);
	const { workspace, server, owner, store, person, call } = pi;
	const from = await project(pi, "Original");
	const to = await project(pi, "Destination");
	const provider = await testModelProvider(server, { workspace: from, name: "Project login", by: owner }, ctx);
	const session = await store.makeWorkspace(
		{
			workspace: from,
			kind: SessionWorkspace.name,
			name: "Recover me",
			by: { kind: "person", person },
			input: { model: { provider, model: "faux-1", thinking: "off" } },
		},
		ctx,
	);
	const by = { kind: "person", person: owner.person } as const;
	const guest = await store.createPerson({ name: "Guest", madeBy: { kind: "manual" } }, ctx);
	await store.setRole(
		{ workspace: from, party: { kind: "person", person: guest }, role: "viewer", by, source: { kind: "manual" } },
		ctx,
	);
	const group = await store.makeWorkspaceGroup({ workspace: from, name: "Team" }, ctx);
	await store.setRole(
		{ workspace: session, party: { kind: "group", group }, role: "viewer", by, source: { kind: "manual" } },
		ctx,
	);
	const { request } = await server.host.root(
		async (root) => {
			const place = await root.get(Workspace, { workspace: session });
			assert.ok(place.raise);
			return place.raise(
				{ type: Question.name, input: { question: "Proceed?" }, why: "Review", to: [person] },
				root,
			);
		},
		ctx,
		{ principal: owner },
	);
	const { conversation } = await call("roam.session.inspect", { session });
	const text = "Keep this handoff with the session.";
	await call("roam.conversation.send", { session, conversation, text, mode: "chat", request_id: "handoff" });
	assert.equal((await call("roam.request.read", { request })).waiting_for_you, true);
	const target = { workspace: session, expected_parent: from };
	const moving = { ...target, to };
	await assert.rejects(call("roam.workspace.archive", { ...target, expected_parent: workspace }), /unavailable/i);
	assert.deepEqual(await call("roam.workspace.archive", target), { workspace: session, parent: from, archived: true });
	await assert.rejects(call("roam.session.inspect", { session }), /unavailable/i);
	await assert.rejects(call("roam.conversation.read", { session, conversation }), /unavailable/i);
	await assert.rejects(call("roam.workspace.move", moving), /unavailable/i);
	const parent = { workspace: from, expected_parent: workspace };
	await call("roam.workspace.archive", parent);
	// The native restore method alone would accept Global and bring back the parent as well as the child.
	await assert.rejects(call("roam.workspace.restore", { ...target, expected_parent: workspace }), /unavailable/i);
	const outer = await call("roam.workspace.archived", { workspace });
	assert.equal(outer.rows.length, 1);
	assert.equal(outer.rows[0].workspace, from);
	await call("roam.workspace.restore", parent);
	const archived = await call("roam.workspace.archived", { workspace });
	assert.deepEqual(archived.rows, [
		{
			workspace: session,
			parent: from,
			kind: SessionWorkspace.name,
			name: "Recover me",
			archived_at: (await store.workspace(session, ctx))?.archivedAt,
		},
	]);
	assert.deepEqual(await call("roam.workspace.restore", target), {
		workspace: session,
		parent: from,
		archived: false,
	});
	assert.equal((await call("roam.request.read", { request })).status, "closed");
	const report = await call("roam.workspace.preview_move", moving);
	assert.deepEqual(report.group_uses, { roles: 1, invites: 0 });
	assert.deepEqual(report.parties, [{ kind: "person", person: guest, role: "viewer", name: "Guest" }]);
	assert.ok(report.things.some((row: { thing: string }) => row.thing === provider));
	assert.deepEqual(report.choices, [{ thing: provider, what: "pi.sessions:choiceModel", count: 1 }]);
	// A choice still names the lost thing natively when this person can no longer see that thing.
	await store.setRole(
		{
			workspace: from,
			thing: provider,
			party: { kind: "person", person },
			role: "none",
			source: { kind: "manual" },
			by,
		},
		ctx,
	);
	const redacted = await call("roam.workspace.preview_move", moving);
	assert.equal(redacted.unseen_things, report.unseen_things + 1);
	assert.deepEqual(redacted.choices, [{ what: "pi.sessions:choiceModel", count: 1 }]);
	assert.equal(JSON.stringify(redacted).includes(provider), false);
	assert.equal(JSON.stringify(redacted).includes("Project login"), false);
	assert.equal((await call("roam.session.inspect", { session })).workspace, from);
	assert.deepEqual(await call("roam.workspace.move", moving), { workspace: session, from, to, roles: 1, invites: 0 });
	const moved = await call("roam.session.inspect", { session });
	assert.equal(moved.session, session);
	assert.equal(moved.conversation, conversation);
	assert.equal(moved.workspace, to);
	assert.equal((await call("roam.conversation.read", { session, conversation })).entries[0].text, text);
	await assert.rejects(call("roam.workspace.move", moving), /unavailable/i);
});

test("moving checks Share and both Move grants independently of preview; visibility is not Move", async (t) => {
	const pi = await fixture(t);
	const { workspace, owner, store, call } = pi;
	const parent = await project(pi, "Source");
	const session = await store.makeWorkspace(
		{
			workspace: parent,
			name: "Owned by someone else",
			kind: SessionWorkspace.name,
			by: { kind: "person", person: owner.person },
			input: {},
		},
		ctx,
	);
	const target = { workspace: session, expected_parent: parent };
	const moving = { ...target, to: workspace };
	async function denied(args = moving) {
		await assert.rejects(call("roam.workspace.preview_move", args), /unavailable/i);
		await assert.rejects(call("roam.workspace.move", args), /unavailable/i);
	}
	await denied(); // Editor on both parents, not Admin on the session.
	await grant(pi, session, "admin");
	await denied({ ...moving, expected_parent: workspace });
	await denied({ ...moving, to: session });
	await assert.rejects(call("roam.workspace.archive", { workspace: session }), /Invalid arguments/);
	await assert.rejects(call("roam.workspace.restore", { ...target, expected_parent: "" }), /Invalid arguments/);
	await assert.rejects(call("roam.workspace.move", { ...moving, as: owner.person }), /Invalid arguments/);
	await call("roam.workspace.preview_move", moving);
	await grant(pi, parent, "editor");
	await grant(pi, workspace, "viewer");
	await denied(); // Destination lost Move after preview.
	await grant(pi, workspace, "editor");
	await grant(pi, parent, "viewer");
	await denied();
	await assert.rejects(call("roam.workspace.archive", target), /unavailable/i);
	await store.setArchived({ parent, workspace: session, archived: true }, ctx);
	assert.equal((await call("roam.workspace.archived", { workspace })).rows[0].workspace, session);
	await assert.rejects(call("roam.workspace.restore", target), /unavailable/i);
	assert.ok((await store.workspace(session, ctx))?.archivedAt);
	await grant(pi, parent, "admin");
	const to = await project(pi, "Other");
	const preview = await call("roam.workspace.preview_move", { workspace: parent, expected_parent: workspace, to });
	assert.equal(preview.archived_left_out, true);
});

test("archive pages grow under an inert scope without exposing a private sibling", async (t) => {
	const pi = await fixture(t);
	const { workspace, owner, store, call, rpc } = pi;
	const parent = await project(pi, "Shared");
	const hidden = await project(pi, "Private", true);
	const by = { kind: "person", person: owner.person } as const;
	const sessions: WorkspaceId[] = [];
	for (let i = 0; i < 51; i++) {
		sessions.push(
			await store.makeWorkspace(
				{ workspace: parent, kind: SessionWorkspace.name, name: String(i), by, input: {} },
				ctx,
			),
		);
	}
	for (const session of sessions) await store.setArchived({ workspace: session, parent, archived: true }, ctx);
	await store.setArchived({ workspace: hidden, parent: workspace, archived: true }, ctx);
	// Even with Move on Global, restoring a private child we cannot see must fail as for an unknown ID.
	const restore = async (id: string) => {
		const { result } = await rpc("tools/call", {
			name: "roam.workspace.restore",
			arguments: { workspace: id, expected_parent: workspace },
		});
		return result;
	};
	const refusal = await restore(hidden);
	assert.equal(refusal.isError, true);
	assert.deepEqual(refusal, await restore("not-there"));
	await grant(pi, parent, "viewer");
	await grant(pi, workspace, "none");
	const page = await call("roam.workspace.archived", { workspace });
	assert.equal(page.next, 50);
	const last = await call("roam.workspace.archived", { workspace, after: page.next });
	assert.equal(last.next, undefined);
	assert.deepEqual(
		[...page.rows, ...last.rows].map((row) => row.workspace),
		sessions.reverse(),
	);
	await assert.rejects(call("roam.workspace.archived", { workspace, after: -1 }), /Invalid arguments/);
});
