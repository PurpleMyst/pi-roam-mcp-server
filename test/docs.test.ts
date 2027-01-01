import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { readShippedDoc, ServerRuntime, SHIPPED_DOCS } from "@earendil-works/pi-roam/v1/server";
import { fixture, root } from "./pi.ts";

test("discover the installed guides and read them by ID, never by path or from private plugins", async (t) => {
	const other = await mkdtemp(join(tmpdir(), "other-plugin-"));
	t.after(() => rm(other, { recursive: true, force: true }));
	const plugin = { name: "other.private", version: "1.0.0", title: "Private", description: "Not shipped with Roam." };
	await writeFile(join(other, "plugin.json"), JSON.stringify(plugin));
	await writeFile(join(other, "README.md"), "# Private\n\nNot for clients.");
	await writeFile(
		join(other, "server.ts"),
		'import { defineFacet } from "@earendil-works/pi-roam/v1"; export default defineFacet(() => {});',
	);
	const { call, server } = await fixture(t, [other]);
	const read = (doc: string, args = {}) => call("roam.docs.read", { doc, ...args });
	const listed = await call("roam.docs.list");
	assert.equal(listed.base[0].doc, "pi:pi-roam");
	assert.ok(listed.base[0].summary);
	// Native headOf is worker implementation, not a production dependency. Compare the installed corpus.
	const { headOf } = await import(join(root, "node_modules/@earendil-works/pi-roam/plugins/docs/doc-text.ts"));
	for (const { topic } of SHIPPED_DOCS) {
		const head = await readShippedDoc(topic, ctx, 8192);
		assert.equal(head.kind, "text");
		const doc = `pi:${topic}`;
		const { title, summary } = listed.base.find((row: { doc: string }) => row.doc === doc);
		assert.deepEqual({ title, summary }, headOf(head.text, doc), doc);
	}
	assert.equal(listed.base.find((r: { doc: string }) => r.doc === "pi:target-api").whole, false);
	assert.doesNotMatch(JSON.stringify(listed), /other\.private|"(path|folder|root)":/);
	const builtins = await call("roam.docs.list", { prefix: "pi.sessions" });
	assert.equal(builtins.plugins.length, 1);
	const id = builtins.plugins[0].docs[0].doc;
	assert.equal(id, "pi.sessions");
	assert.match((await read(id)).text, /^# Sessions/);
	assert.match((await read("purplemyst.mcp:tools")).text, /roam\.session\.create/);
	const guide = await read("pi:pi-roam");
	assert.equal(guide.path, undefined);
	const outline = await read(guide.doc, { outline: true });
	const roles = outline.headings.find((h: { title: string }) => h.title === "Roles");
	const section = await read(guide.doc, { section: roles.key });
	assert.deepEqual(section, await read(guide.doc, { section: roles.title }));
	assert.equal(section.text.length, roles.span);
	assert.match(section.text, /^## Roles/);
	assert.doesNotMatch(section.text, /## Sessions/);
	for (const doc of [
		plugin.name,
		"pi:../package",
		"purplemyst.mcp:../SECURITY",
		"pi.sessions:../plugin",
		"/etc/passwd",
	]) {
		await assert.rejects(read(doc), /roam.docs.list/);
	}
	for (const args of [
		{ page: 1 },
		{ outline: true, part: 1 },
		{ part: 2 },
		{ outline: true, page: 2 },
		{ section: "h9999" },
	]) {
		await assert.rejects(read(guide.doc, args), /section|outline|part|page/i);
	}
	// Only edit the staged copy. Equal byte lengths must not defeat mtime invalidation.
	const plugins = (await server.host.registry(ServerRuntime, ctx)).value.plugins.rows();
	const own = plugins.all.find((row) => row.manifest?.name === "purplemyst.mcp");
	assert.ok(own);
	const staged = plugins.location(own.plugin, own.root)?.dir;
	assert.ok(staged?.startsWith(join(tmpdir(), "roam-mcp-")));
	const sample = join(staged!, "docs", "tools.md");
	for (const word of ["First", "Other"]) {
		await writeFile(sample, `# ${word}\nNo blank line.\n\n## ${word} section\n`);
		const stamp = word === "First" ? 1000000000 : 1000000002;
		await utimes(sample, stamp, stamp);
		const found = await call("roam.docs.list", { prefix: "purplemyst.mcp" });
		const about = found.plugins[0].docs.find((r: { doc: string }) => r.doc === "purplemyst.mcp:tools");
		assert.equal(about.title, word);
		assert.equal(about.summary, "No blank line.");
		const outline = await read("purplemyst.mcp:tools", { outline: true });
		assert.equal(outline.headings.at(-1).title, `${word} section`);
	}
});

test("the installed Native Things examples work with actual project, session and Thing IDs", async (t) => {
	const { call, workspace, server } = await fixture(t);
	const { text } = await call("roam.docs.read", { doc: "purplemyst.mcp:tools", section: "Native Things" });
	const { workspace: projectId } = await call("roam.project.create", {
		workspace,
		name: "Video",
		folder: server.home,
	});
	const project = { workspace: projectId };
	const { session } = await call("roam.session.create", { ...project, name: "Watch" });
	const ids: Record<string, string> = { PROJECT_ID: project.workspace, SESSION_ID: session };
	const [offer, lookup, create, change, read, add] = Array.from(
		(text as string).matchAll(/```json\n([\s\S]*?)```/g),
		([, json]) =>
			() =>
				JSON.parse(json, (_, value) =>
					typeof value === "string" && Object.hasOwn(ids, value) ? ids[value] : value,
				),
	);
	assert.deepEqual((await call("roam.thing.describe", offer())).tools, ["roam.widget.create"]);
	ids.WIDGET_ID = (await call("roam.widget.create", create())).widget;
	assert.equal((await call("roam.thing.describe", lookup())).home, project.workspace);
	await call("roam.widget.change_state", change());
	assert.equal((await call("roam.widget.state", read())).value.latest.title, "Cut 17");
	ids.BOARD_ID = (await call("roam.board.create", { ...project, name: "Storyboard" })).board;
	assert.deepEqual((await call("roam.board.add", add())).items, ["frame-1"]);
});

test("reference titles give introductions; consecutive parts reproduce the installed Markdown exactly", async (t) => {
	const { call } = await fixture(t);
	const doc = "pi:target-api";
	await assert.rejects(call("roam.docs.read", { doc }), /section/);
	const first = await call("roam.docs.read", { doc, outline: true });
	const intro = await call("roam.docs.read", { doc, section: first.headings[0].key });
	assert.equal(intro.chars, first.headings[0].own);
	const installed = join(root, "node_modules/@earendil-works/pi-roam/docs");
	const source = await readFile(join(installed, "target-api.md"), "utf8");
	assert.equal(intro.text, source.slice(0, source.indexOf("\n## ") + 1));
	const last = await call("roam.docs.read", { doc, outline: true, page: first.pages });
	const end = last.headings.at(-1);
	const lastSection = await call("roam.docs.read", { doc, section: end.key });
	assert.ok(lastSection.text.startsWith(`${"#".repeat(end.level)} ${end.title}`));
	assert.equal(lastSection.chars, source.length - source.lastIndexOf(`${"#".repeat(end.level)} ${end.title}`));
	const large = "pi:plugins";
	const page = await call("roam.docs.read", { doc: large });
	assert.ok(page.text.length <= 30000 && page.parts > 1);
	let text = page.text;
	for (let part = 2; part <= page.parts; part++) text += (await call("roam.docs.read", { doc: large, part })).text;
	assert.equal(text, await readFile(join(installed, "plugins.md"), "utf8"));
});
