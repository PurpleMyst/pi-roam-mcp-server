import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { fixture } from "./pi.ts";

test("a persona creates a native project and collaborates on its live Markdown", async (t) => {
	const { call, workspace, server, store, person } = await fixture(t);
	const { things } = await call("roam_things", { workspace, kind: "pi.environments.machine" });
	const machine = things.find((row: { kind: string }) => row.kind === "pi.environments.this-device").thing;
	const project = await call("roam_create_project", { workspace, name: "Launch", folder: server.home, machine });
	const row = await store.workspace(project.workspace, ctx);
	assert.equal(row?.parent, workspace);
	assert.equal(row?.kind, "pi.coding.project");
	await assert.rejects(
		call("roam_create_project", { ...project, name: "Missing", folder: `${server.home}/no-such-folder` }),
		/folder/,
	);

	const { session } = await call("roam_create", { ...project, name: "Review" });
	const { document } = await call("roam_create_document", { ...project, name: "Alpha plan", markdown: "A🌱B and B" });
	assert.deepEqual((await store.thing(document, ctx))?.madeBy, { kind: "person", person });
	const local = await call("roam_create_document", { workspace: session, name: "Beta Plán" });
	await call("roam_create_document", { workspace: session, name: "Notes" });
	const filter = { workspace: session, kind: "pi.markdown-documents.document", query: "pla", limit: 1 };
	const docs = await call("roam_things", filter);
	assert.equal(docs.total, 1);
	assert.equal(docs.things[0].thing, local.document);
	const first = await call("roam_things", { ...filter, inherited: true });
	assert.equal(first.total, 2);
	assert.equal(first.things[0].workspace, project.workspace);
	assert.equal(first.things[0].thing, document);
	const next = await call("roam_things", { ...filter, inherited: true, offset: first.next_offset });
	assert.equal(next.things[0].thing, local.document);
	assert.equal(next.next_offset, undefined);

	const page = await call("roam_read_document", { workspace: session, document, limit: 2 });
	assert.deepEqual(page, { markdown: "A🌱", next_offset: 2 });
	assert.deepEqual(await call("roam_read_document", { document, offset: page.next_offset }), { markdown: "B and B" });

	await assert.rejects(
		call("roam_edit_document", {
			document,
			edits: [
				{ old: "A", new: "Z" },
				{ old: "B", new: "C" },
			],
		}),
		/exactly once/,
	);
	assert.equal((await call("roam_read_document", { document })).markdown, "A🌱B and B");
	await call("roam_edit_document", {
		document,
		edits: [
			{ old: "A", new: "Z" },
			{ old: "Z🌱", new: "Seed " },
		],
	});
	assert.equal((await call("roam_read_document", { ...project, document })).markdown, "Seed B and B");
	await call("roam_write_document", { document, markdown: "# Done" });
	assert.equal((await call("roam_read_document", { document })).markdown, "# Done");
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
	await assert.rejects(call("roam_things", { workspace: hiddenProject }), /unavailable/);
	await assert.rejects(call("roam_create_project", { workspace: hiddenProject, folder: server.home, name: "No" }));
	await assert.rejects(call("roam_create_document", { workspace: hiddenProject, name: "No" }));

	const { document } = await call("roam_create_document", { workspace, name: "Draft", markdown: "Original" });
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
	await assert.rejects(call("roam_write_document", { document, markdown: "Replace" }));
	await assert.rejects(call("roam_edit_document", { document, edits: [{ old: "Original", new: "Replace" }] }));
	assert.equal((await call("roam_read_document", { document })).markdown, "Original");
	await share("none");
	const hidden = await call("roam_things", { workspace, kind: "pi.markdown-documents.document" });
	assert.deepEqual(hidden.things, []);
	await assert.rejects(call("roam_read_document", { document }), /unavailable/);
	await assert.rejects(call("roam_read_document", { workspace, document }), /unavailable/);
});
