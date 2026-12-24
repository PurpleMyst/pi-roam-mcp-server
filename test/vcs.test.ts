import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as ctx, sessionOf } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { NEW_FOLDER_FILES, PATCH_MAX, Vcs } from "@earendil-works/pi-roam/v1/vcs";
import { fixture } from "./pi.ts";

async function review(t: TestContext) {
	const { call, workspace, server, store, owner, person } = await fixture(t);
	const by = { kind: "person", person: owner.person } as const;
	const session = sessionOf(
		await store.makeWorkspace(
			{ workspace, name: "Review", kind: SessionWorkspace.name, input: { shared: true }, by },
			ctx,
		),
	);
	const { location, conversation } = await call("roam.session.inspect", { session });
	const read = (view: string, fields = {}) => call("roam.vcs.read", { session, view, ...fields });
	const grant = { by, source: { kind: "manual" }, party: { kind: "person", person } } as const;
	const machineRole = (role: "viewer" | "none") =>
		store.setRole({ workspace, thing: location.machine, role, ...grant }, ctx);
	const sessionRole = (role: "editor" | "participant" | "none") =>
		store.setRole({ workspace: session, role, ...grant }, ctx);
	assert.ok(location.folder.startsWith(server.home + sep));
	return { call, read, workspace, session, server, owner, location, conversation, machineRole, sessionRole };
}

// An unborn repository in this fixture's scratch folder; no checkout, commits or user config needed.
async function repository(folder: string) {
	const git = join(folder, ".git");
	await mkdir(join(git, "refs", "heads"), { recursive: true });
	await mkdir(join(git, "objects"));
	await writeFile(join(git, "HEAD"), "ref: refs/heads/example\n");
}

test("VCS stack → files and grouped folders → Unicode patch pages, all without a worker", async (t) => {
	const {
		read,
		workspace,
		session,
		server,
		location: { folder },
	} = await review(t);
	await assert.rejects(read("comments", { session: workspace }), /unavailable/);
	assert.equal((await read("stack")).kind, "none");
	await repository(folder);
	assert.equal((await read("stack")).range, null);
	await writeFile(join(folder, "note.txt"), "A🌿B\n");
	await mkdir(join(folder, "generated"));
	for (let i = 0; i < NEW_FOLDER_FILES; i++) await writeFile(join(folder, "generated", String(i)), "file");
	const { range, revisions, branch } = await read("stack");
	assert.equal(branch, "example");
	assert.equal(revisions[0].kind, "working");
	assert.deepEqual(range, { from: revisions[0].revision, to: revisions[0].revision });
	const first = await read("files", { range, limit: 1 });
	assert.equal(first.files[0].path, "note.txt");
	assert.equal(first.files[0].status, "added");
	assert.equal(first.total, 2);
	const second = await read("files", { range, offset: first.next_offset });
	assert.deepEqual(second.folders, [{ path: "generated", files: NEW_FOLDER_FILES }]);
	const expanded = await read("files", { range, folder: second.folders[0].path, limit: 2 });
	assert.equal(expanded.total, NEW_FOLDER_FILES);
	assert.equal(expanded.files.length, 2);
	const target = { range: first.range, path: first.files[0].path };
	const patch = await read("patch", target);
	assert.match(patch.text, /\+A🌿B/);
	const limit = patch.text.indexOf("🌿") + 1;
	const start = await read("patch", { ...target, limit });
	assert.ok(start.text.endsWith("🌿"));
	assert.equal(start.cut, false);
	const end = await read("patch", { ...target, offset: start.next_offset });
	assert.equal(start.text + end.text, patch.text);
	assert.equal(end.next_offset, undefined);
	// Each read sees the current working tree. Native truncation is independent of MCP paging.
	await writeFile(join(folder, "note.txt"), "line\n".repeat(Math.ceil(PATCH_MAX / 5)));
	const huge = await read("patch", target);
	assert.equal(huge.cut, true);
	assert.equal(huge.next_offset, 8192);
	await assert.rejects(
		read("files", { range: { from: "invalid-revision", to: "also-invalid" } }),
		(error: Error) => /Refresh stack/.test(error.message) && !error.message.includes("invalid-revision"),
	);
	await assert.rejects(read("patch", { range }), /path/);
	await assert.rejects(read("files"), /range/);
	await assert.rejects(read("stack", { range }), /range/);
	await assert.rejects(read("patch", { ...target, previous: "../another" }), /relative/);
	await assert.rejects(read("comments", { full: false }), /Only patch/);
	await assert.rejects(read("stack", { limit: 51 }), /50 rows/);
	await assert.rejects(read("stack", { at: { folder } }), /Invalid arguments/);
	assert.equal((await server.workers(ctx))[session], undefined);
});

test("VCS follows machine Read boundaries; only published threads follow session access alone", async (t) => {
	const { call, read, session, server, owner, location: at, conversation, machineRole, sessionRole } = await review(t);
	await repository(at.folder);
	await writeFile(join(at.folder, "file"), "text\n");
	const { range } = await read("stack");
	const anchor = { path: "file", side: "new", line: 1, endLine: 1, range } as const;
	await server.host.root(
		async (root) => {
			const vcs = await root.get(Vcs, { session });
			await vcs.comment({ at, anchor: { ...anchor, quote: ["draft"] }, body: "unpublished" }, root);
		},
		ctx,
		{ principal: owner },
	);
	const thread = await server.host.root(
		async (root) => {
			const vcs = await root.get(Vcs, { session });
			const { comment } = await vcs.comment(
				{ at, anchor: { ...anchor, quote: ["x".repeat(3000)] }, body: "check" },
				root,
			);
			await vcs.reply({ comment, body: "done" }, root);
			await vcs.resolve({ comment, resolved: true }, root);
			await vcs.comment({ at, anchor: { ...anchor, quote: ["text"] }, body: "another" }, root);
			return comment;
		},
		ctx,
		{ principal: { kind: "worker", session } },
	);
	const folder = join(at.folder, "subdirectory");
	await mkdir(folder);
	await machineRole("viewer");
	await sessionRole("participant");
	assert.equal((await read("stack")).root, at.folder);
	await machineRole("none");
	await assert.rejects(read("files", { range }), /machine/);
	await machineRole("viewer");
	// Editor here gives Use. With Read alone, the new folder is allowed but the root above it isn't.
	await sessionRole("editor");
	await call("roam.session.configure", { session, conversation, location: { ...at, folder } });
	assert.equal((await read("stack")).root, at.folder);
	await sessionRole("participant");
	await assert.rejects(read("stack"), /machine/);
	await machineRole("none");
	const page = await read("comments", { limit: 1 });
	assert.equal(page.total, 3);
	assert.equal(page.comments[0].comment, thread);
	assert.equal(page.comments[0].state, "resolved");
	assert.equal(page.comments[0].quote_cut, true);
	assert.equal(page.comments[0].quote.length, 2048);
	const next = await read("comments", { offset: page.next_offset });
	assert.equal(next.comments[0].thread, thread);
	assert.equal(next.comments[0].body, "done");
	assert.equal(next.comments[0].path, "file");
	assert.deepEqual(next.comments[0].range, range);
	assert.equal(next.comments[1].state, "open");
	await sessionRole("none");
	await assert.rejects(read("comments"), /unavailable/);
	assert.equal((await server.workers(ctx))[session], undefined);
});
