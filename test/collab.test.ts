import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { fixture } from "./pi.ts";

test("a persona creates a native project and collaborates on its live Markdown", async (t) => {
	const { call, workspace, server, store, person } = await fixture(t);
	const { things } = await call("roam.thing.list", { workspace, kind: "pi.environments.machine" });
	const machine = things.find((row: { kind: string }) => row.kind === "pi.environments.this-device").thing;
	const { workspace: projectId } = await call("roam.project.create", {
		workspace,
		name: "Launch",
		folder: server.home,
		machine,
	});
	const project = { workspace: projectId };
	const row = await store.workspace(project.workspace, ctx);
	assert.equal(row?.parent, workspace);
	assert.equal(row?.kind, "pi.coding.project");
	await assert.rejects(
		call("roam.project.create", { ...project, name: "Missing", folder: `${server.home}/no-such-folder` }),
		/folder/,
	);

	const place = await call("roam.workspace.inspect", project);
	assert.equal(place.name, "Launch");
	assert.equal(place.kind, Project.name);
	assert.equal(place.parent, workspace);
	assert.equal(place.private, false);
	assert.ok(place.makes.includes("pi.sessions.session"));
	assert.equal(place.can.make, true);
	assert.equal(place.can.move, true);
	assert.equal(place.can.request, true);
	assert.deepEqual(place.defaults, {
		workspace: project.workspace,
		location: { kind: "folder", location: { machine, folder: server.home } },
		model: null,
		shared: true,
	});
	// Use a fresh receipt directly; no inspect in between, and no new worker before the send.
	const { session, conversation } = await call("roam.session.create", { ...project, name: "Review" });
	assert.ok(conversation);
	assert.equal((await server.workers(ctx))[session], undefined);
	const note = await call("roam.conversation.send", {
		session,
		conversation,
		text: "First note",
		mode: "chat",
		request_id: "note",
	});
	assert.equal(note.conversation, conversation);
	assert.equal((await call("roam.workspace.inspect", { workspace: session })).defaults, undefined);
	const { document } = await call("roam.document.create", { ...project, name: "Alpha plan", markdown: "A🌱B and B" });
	assert.deepEqual((await store.thing(document, ctx))?.madeBy, { kind: "person", person });
	const local = await call("roam.document.create", { workspace: session, name: "Beta Plán" });
	await call("roam.document.create", { workspace: session, name: "Notes" });
	const filter = { workspace: session, kind: "pi.markdown-documents.document", query: "pla", limit: 1 };
	const docs = await call("roam.thing.list", filter);
	assert.equal(docs.total, 1);
	assert.equal(docs.things[0].thing, local.document);
	const first = await call("roam.thing.list", { ...filter, inherited: true });
	assert.equal(first.total, 2);
	assert.equal(first.things[0].workspace, project.workspace);
	assert.equal(first.things[0].thing, document);
	const next = await call("roam.thing.list", { ...filter, inherited: true, offset: first.next_offset });
	assert.equal(next.things[0].thing, local.document);
	assert.equal(next.next_offset, undefined);

	const page = await call("roam.document.read", { workspace: session, document, limit: 2 });
	assert.deepEqual(page, { via: session, url: null, url_reason: "no_public_base", markdown: "A🌱", next_offset: 2 });
	assert.deepEqual(await call("roam.document.read", { document, offset: page.next_offset }), {
		via: project.workspace,
		url: null,
		url_reason: "no_public_base",
		markdown: "B and B",
	});

	await assert.rejects(
		call("roam.document.edit", {
			document,
			edits: [
				{ old: "A", new: "Z" },
				{ old: "B", new: "C" },
			],
		}),
		/exactly once/,
	);
	assert.equal((await call("roam.document.read", { document })).markdown, "A🌱B and B");
	await call("roam.document.edit", {
		document,
		edits: [
			{ old: "A", new: "Z" },
			{ old: "Z🌱", new: "Seed " },
		],
	});
	assert.equal((await call("roam.document.read", { ...project, document })).markdown, "Seed B and B");
	await call("roam.document.write", { document, markdown: "# Done" });
	assert.equal((await call("roam.document.read", { document })).markdown, "# Done");
});

test("discovery and document access follow the person's current roles, even with a known ID", async (t) => {
	const { call, workspace, store, owner, person, server } = await fixture(t);
	const by = { kind: "person", person: owner.person } as const;
	const hiddenProject = await store.makeWorkspace(
		{
			workspace,
			name: "Private",
			kind: Project.name,
			input: { folder: server.home, private: true },
			by,
		},
		ctx,
	);
	await assert.rejects(call("roam.thing.list", { workspace: hiddenProject }), /unavailable/);
	await assert.rejects(call("roam.project.create", { workspace: hiddenProject, folder: server.home, name: "No" }));
	await assert.rejects(call("roam.document.create", { workspace: hiddenProject, name: "No" }));
	await assert.rejects(call("roam.workspace.inspect", { workspace: hiddenProject }), /unavailable/);
	await store.setRole(
		{ workspace: hiddenProject, role: "viewer", party: { kind: "person", person }, source: { kind: "manual" }, by },
		ctx,
	);
	const inspect = () => call("roam.workspace.inspect", { workspace: hiddenProject });
	const view = await inspect();
	assert.equal(view.private, true);
	assert.equal(view.can.rename, false);
	assert.equal(view.can.make, false);
	assert.equal(view.can.share, false);
	assert.equal(view.can.move, false);
	assert.equal(view.defaults.location.location.folder, server.home);
	const {
		things: [defaults],
	} = await call("roam.thing.list", { workspace: hiddenProject, kind: "pi.sessions.defaults" });
	await store.setRole(
		{
			workspace: hiddenProject,
			thing: defaults.thing,
			role: "none",
			party: { kind: "person", person },
			source: { kind: "manual" },
			by,
		},
		ctx,
	);
	assert.equal((await inspect()).defaults, null);

	const { document } = await call("roam.document.create", { workspace, name: "Draft", markdown: "Original" });
	const share = (role: "viewer" | "none") =>
		store.setRole(
			{
				workspace,
				thing: document,
				party: { kind: "person", person },
				role,
				by,
				source: { kind: "manual" },
			},
			ctx,
		);
	await share("viewer");
	await assert.rejects(call("roam.document.write", { document, markdown: "Replace" }));
	await assert.rejects(call("roam.document.edit", { document, edits: [{ old: "Original", new: "Replace" }] }));
	assert.equal((await call("roam.document.read", { document })).markdown, "Original");
	await share("none");
	const hidden = await call("roam.thing.list", { workspace, kind: "pi.markdown-documents.document" });
	assert.deepEqual(hidden.things, []);
	await assert.rejects(call("roam.document.read", { document }), /unavailable/);
	await assert.rejects(call("roam.document.read", { workspace, document }), /unavailable/);
});
