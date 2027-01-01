import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { BoardKind } from "@earendil-works/pi-roam/v1/canvas";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { WidgetKind } from "@earendil-works/pi-roam/v1/html-widgets";
import { DocumentKind } from "@earendil-works/pi-roam/v1/markdown-documents";
import { InstructionsKind } from "@earendil-works/pi-roam/v1/prompt";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { control } from "../control.ts";
import { relay } from "./address.ts";
import { fixture } from "./pi.ts";

const describe = "roam.thing.describe";
const html = "<!doctype html><p>private renderer source</p>";
const changes = [{ op: "set", key: "latest", value: { title: "Cut 17" } }];
const item = {
	id: "frame-1",
	x: 0,
	y: 0,
	w: 150,
	h: 60,
	rotation: 0,
	style: { color: "ink", stroke: "medium", fill: "none" },
	body: { kind: "rect" },
};

test("a project widget keeps shared state; inherited reads never redirect a write to its home", async (t) => {
	const { call, workspace, person, server, store } = await fixture(t);
	const { workspace: projectId } = await call("roam.project.create", { workspace, name: "Cuts", folder: server.home });
	const project = { workspace: projectId };
	const { session } = await call("roam.session.create", { ...project, name: "View" });
	const offer = await call(describe, { ...project, kind: WidgetKind.name });
	assert.equal(offer.native_make, true);
	assert.deepEqual(offer.tools, ["roam.widget.create"]);
	const { widget, workspace: via } = await call("roam.widget.create", { ...project, name: "Latest", html });
	const made = { widget, workspace: via };
	assert.equal(made.workspace, project.workspace);
	assert.deepEqual((await store.thing(widget, ctx))?.madeBy, { kind: "person", person });
	const through = { workspace: session, widget };
	const visible = await call(describe, { workspace: session, thing: widget });
	assert.equal(visible.via, session);
	assert.equal(visible.home, project.workspace);
	assert.equal(visible.placement, "above");
	assert.deepEqual(visible.tools, ["roam.widget.state"]);
	assert.ok(!visible.ticks.includes("source"));
	assert.deepEqual(await call("roam.widget.state", through), {
		widget,
		home: project.workspace,
		url: null,
		url_reason: "no_public_base",
		newest_version: 1,
		revision: 0,
		value: {},
	});
	await assert.rejects(call("roam.widget.change_state", { ...through, changes }), /unavailable/i);
	const change = (ops: unknown[]) => call("roam.widget.change_state", { ...made, changes: ops });
	assert.deepEqual(await change([...changes, { op: "set", key: "other", value: null }]), { widget, revision: 1 });
	assert.deepEqual((await call("roam.widget.state", { ...through, keys: ["latest", "missing"] })).value, {
		latest: { title: "Cut 17" },
	});
	assert.equal((await change(changes)).revision, 2);
	await change([{ op: "delete", key: "latest" }]);
	assert.deepEqual((await call("roam.widget.state", made)).value, { other: null });

	await store.setSwitch({ workspace: session, item: { kind: "thing", thing: widget }, shown: false }, ctx);
	await assert.rejects(call(describe, { workspace: session, thing: widget }), /unavailable/i);
	await assert.rejects(call("roam.widget.state", through), /unavailable/i);
	assert.equal((await server.workers(ctx))[session], undefined);
	const trail = await control(server.dataDir, { action: "activity" });
	assert.doesNotMatch(JSON.stringify(trail), /private renderer|Cut 17/);
});

test("native version updates and plugin switches keep the same widget and invalidate stale offers", async (t) => {
	const { server, call, workspace, owner } = await fixture(t);
	const made = { workspace, widget: (await call("roam.widget.create", { workspace, name: "Latest", html })).widget };
	const query = { workspace, thing: made.widget };
	await call("roam.widget.change_state", { ...made, changes });
	await server.host.root(
		async (root) => {
			const ref = await root.get(WidgetKind.contract, query);
			assert.ok(ref.writeVersion);
			await ref.writeVersion({ html: "<p>second private renderer</p>" }, root);
		},
		ctx,
		{ principal: owner },
	);
	const { plugins } = (await server.host.registry(ServerRuntime, ctx)).value;
	const toggle = async (on: boolean) => {
		const answer = await plugins.change({ kind: "switch", request: { plugins: ["pi.html-widgets"], on } }, ctx);
		assert.equal(answer.kind, "delivered");
	};
	await toggle(false);
	await assert.rejects(call(describe, query), /unavailable/i);
	await assert.rejects(call(describe, { workspace, kind: WidgetKind.name }), /unavailable/i);
	await assert.rejects(call("roam.widget.change_state", { ...made, changes }), /Unknown tool/);
	await assert.rejects(call("roam.widget.create", { workspace, name: "No", html }), /Unknown tool/);
	assert.ok((await call("roam.board.create", { workspace, name: "Still enabled" })).board);
	await toggle(true);
	assert.deepEqual(await call("roam.widget.state", made), {
		widget: made.widget,
		home: workspace,
		url: null,
		url_reason: "no_public_base",
		newest_version: 2,
		revision: 1,
		value: { latest: { title: "Cut 17" } },
	});
});

test("native grants, not the discovery snapshot or a workspace role, decide access", async (t) => {
	const { call, server, store, workspace: parent, owner, person } = await fixture(t);
	await relay(server, "https://relay.example");
	const by = { kind: "person", person: owner.person } as const;
	const workspace = await store.makeWorkspace(
		{
			workspace: parent,
			kind: Project.name,
			input: { folder: server.home, private: true },
			name: "Private",
			by,
		},
		ctx,
	);
	const widget = await store.make({ workspace, kind: WidgetKind.name, name: "Survey", input: { html }, by }, ctx);
	const target = { workspace, widget };
	const query = { workspace, thing: widget };
	const party = { kind: "person", person } as const;
	const share = { workspace, party, by, source: { kind: "manual" } } as const;
	const mutate = () => call("roam.widget.change_state", { ...target, changes });
	await assert.rejects(call(describe, query), /unavailable/i);
	await assert.rejects(call("roam.machine.list", { workspace }), /unavailable/i);
	await store.setRole({ ...share, thing: widget, role: "viewer" }, ctx);
	await assert.rejects(call("roam.thing.list", { workspace }));
	const direct = await call(describe, query);
	assert.equal(direct.url, `https://relay.example/at/w/${workspace}/t/${widget}`);
	assert.equal(direct.session_url, undefined);
	assert.deepEqual(direct.ticks, ["read"]);
	assert.deepEqual(direct.tools, ["roam.widget.state", "roam.widget.change_state"]);
	await server.host.root(
		async (root) => {
			const ref = await root.get(WidgetKind.contract, query);
			assert.ok(ref.changeState);
			assert.equal(ref.readVersion, undefined);
			assert.equal(ref.writeVersion, undefined);
		},
		ctx,
		{ principal: { ...party, name: "Reviewer" } },
	);
	assert.equal((await mutate()).revision, 1);
	await store.setRole({ ...share, thing: widget, role: "none" }, ctx);
	await assert.rejects(mutate(), /unavailable/i);
	await assert.rejects(call("roam.widget.state", target), /unavailable/i);
	await store.setRole({ ...share, role: "viewer" }, ctx);
	await assert.rejects(call("roam.widget.create", { workspace, name: "No", html }), /create/i);
	await assert.rejects(call("roam.board.create", { workspace, name: "No" }), /create/i);
	const board = await store.make({ workspace, kind: BoardKind.name, name: "Notes", input: {}, by }, ctx);
	const add = () => call("roam.board.add", { workspace, board, items: [item] });
	assert.deepEqual((await call(describe, { workspace, thing: board })).tools, ["roam.board.read"]);
	assert.equal((await call(describe, { workspace, kind: BoardKind.name })).native_make, false);
	await assert.rejects(add(), /unavailable/i);
	await store.setRole({ ...share, role: "participant" }, ctx);
	assert.deepEqual((await call(describe, { workspace, thing: board })).tools, ["roam.board.read", "roam.board.add"]);
	await add();
	await store.setRole({ ...share, role: "viewer" }, ctx);
	await assert.rejects(add(), /unavailable/i);
	assert.equal((await call("roam.board.read", { workspace, board })).items.length, 1);
});

test("canvas reads follow stacking order, not request order; existing IDs are not replacements", async (t) => {
	const { call, workspace: parent, server, store, person } = await fixture(t);
	const { workspace } = await call("roam.project.create", { workspace: parent, name: "Launch", folder: server.home });
	const { board, workspace: via } = await call("roam.board.create", { workspace, name: "Sketch" });
	const made = { board, workspace: via };
	assert.equal(made.workspace, workspace);
	const add = (items: unknown[]) => call("roam.board.add", { ...made, items });
	const read = (args = {}) => call("roam.board.read", { ...made, ...args });
	assert.deepEqual(await add([item, { ...item, id: "frame-2", x: 300 }]), { items: ["frame-1", "frame-2"] });
	await add([{ ...item, x: 999 }]);
	const first = await read({ limit: 1 });
	assert.deepEqual(first.items, [{ ...item, z: 0, author: { kind: "person", person } }]);
	assert.equal(first.more, 1);
	assert.equal(first.next, 0);
	const last = await read({ after: first.next });
	assert.equal(last.items[0].id, "frame-2");
	assert.equal(last.next, undefined);
	assert.equal(last.more, 0);
	assert.equal((await read({ region: { x: 0, y: 0, w: 20, h: 20 } })).items.length, 1);
	await assert.rejects(add([{ ...item, author: { kind: "server" } }]), /unknown field/);
	// Schema-valid but refused by the native store. No raw exception or partial batch.
	await assert.rejects(
		add([
			{ ...item, id: "third" },
			{ ...item, id: "secret", body: { kind: "pencil", points: [0, 0, 1, 1, 1] } },
		]),
		{ message: "Drawing refused. Check items, size and access." },
	);
	assert.equal((await read()).items.length, 2);
	const stroke = { kind: "pencil", points: Array(4000).fill(0.1234567890123456) };
	await add([
		{ ...item, body: stroke, id: "p1" },
		{ ...item, body: stroke, id: "p2" },
	]);
	const bounded = await read({ after: last.items[0].z });
	assert.equal(bounded.more, 1);
	assert.equal(bounded.items[0].body.points.length, 4000);
	assert.equal((await read({ after: bounded.next })).items[0].id, "p2");
	await assert.rejects(call("roam.widget.state", { workspace, widget: board }), /unavailable/i);
	await store.move({ workspace: parent, from: workspace, thing: board }, ctx);
	await assert.rejects(add([item]), /unavailable/i);
	assert.equal((await call(describe, { workspace, thing: board })).home, parent);
	await store.remove({ workspace: parent, thing: board }, ctx);
	await assert.rejects(read(), /unavailable/i);
});

test("describe is scoped metadata; only named text and picker data are read", async (t) => {
	const { call, store, owner, workspace, server, person } = await fixture(t);
	const by = { kind: "person", person: owner.person } as const;
	const instructions = await store.make(
		{
			workspace,
			kind: InstructionsKind.name,
			name: "Plan",
			input: { text: "A🌱B" },
			by,
		},
		ctx,
	);
	const { workspace: project } = await call("roam.project.create", { workspace, name: "Home", folder: server.home });
	const at = { workspace: project, instructions };
	const page = await call("roam.instructions.read", { ...at, limit: 2 });
	assert.equal(page.text, "A🌱");
	assert.equal(page.home, workspace);
	assert.equal((await call("roam.instructions.read", { ...at, offset: page.next_offset })).text, "B");
	const info = await call(describe, { workspace: project, thing: instructions });
	assert.deepEqual(info.tools, ["roam.instructions.read"]);
	assert.doesNotMatch(JSON.stringify(info), /🌱/);
	const {
		machines: [machine],
	} = await call("roam.machine.list", { workspace: project, limit: 1 });
	assert.deepEqual(machine, {
		machine: machine.machine,
		name: "This device",
		access: "use",
		agents_work: true,
		status: "ready",
	});
	assert.equal(
		(await call(describe, { workspace: project, thing: machine.machine })).implements,
		"pi.environments.machine",
	);
	await store.setSwitch({ workspace: project, item: { kind: "thing", thing: machine.machine }, shown: false }, ctx);
	assert.deepEqual((await call("roam.machine.list", { workspace: project })).machines, []);
	const { document } = await call("roam.document.create", { workspace, name: "Plan" });
	assert.deepEqual((await call(describe, { workspace, kind: DocumentKind.name })).tools, ["roam.document.create"]);
	assert.deepEqual((await call(describe, { workspace, thing: document })).tools, [
		"roam.document.read",
		"roam.document.edit",
		"roam.document.write",
	]);
	const {
		things: [defaults],
	} = await call("roam.thing.list", { workspace: project, kind: "pi.sessions.defaults" });
	const other = await call(describe, { workspace: project, thing: defaults.thing });
	assert.equal(other.mode, "override");
	assert.deepEqual(other.tools, []);
	assert.doesNotMatch(JSON.stringify(other), /folder|schema|policy/i);
	for (const args of [
		{},
		{ thing: instructions, kind: InstructionsKind.name },
		{ kind: Project.name },
		{ kind: "pi.environments.machine" },
		{ kind: "missing.kind" },
		{ thing: instructions, method: "set" },
	]) {
		await assert.rejects(call(describe, { workspace, ...args }), /unavailable|exactly one|unknown field/i);
	}
	await store.setRole(
		{
			workspace,
			thing: instructions,
			party: { kind: "person", person },
			role: "none",
			by,
			source: { kind: "manual" },
		},
		ctx,
	);
	await assert.rejects(call("roam.instructions.read", at), /unavailable/i);
});

test("widget inputs and responses are bounded, closed and never yield a partial change", async (t) => {
	const { call, workspace } = await fixture(t);
	const make = (html: string) => call("roam.widget.create", { workspace, name: "Test", html });
	await assert.rejects(make("🌱".repeat(524289)), /2 MiB/);
	const made = { workspace, widget: (await make(html)).widget };
	const change = (changes: unknown[]) => call("roam.widget.change_state", { ...made, changes });
	const set = (key: string, value: unknown) => ({ op: "set", key, value });
	let deep: unknown = 1;
	for (let i = 0; i < 35; i++) deep = [deep];
	for (const bad of [
		set("__proto__", true),
		set("secret", { constructor: 1 }),
		set("x", deep),
		set("latest", "duplicate"),
		set("x", "🌱".repeat(8192)),
		{ op: "delete", key: "x", value: 1 },
		{ op: "set", key: "x" },
		{ op: "run", code: "secret" },
	]) {
		await assert.rejects(change([...changes, bad]), (error: Error) => {
			assert.doesNotMatch(error.message, /secret|outcome unknown/i);
			return true;
		});
	}
	assert.equal((await call("roam.widget.state", made)).revision, 0);
	for (const key of ["a", "b"]) await change([set(key, "x".repeat(17000))]);
	await assert.rejects(call("roam.widget.state", made), /keys/);
	assert.deepEqual(Object.keys((await call("roam.widget.state", { ...made, keys: ["a"] })).value), ["a"]);
});
