import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx, SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { BROWSER_SKIP, Browser, DESKTOP } from "@earendil-works/pi-roam/v1/testing";
import { arrival } from "../links.ts";
import { relay } from "./address.ts";
import { fixture } from "./pi.ts";

test("live relay links retain the via, relay prefix and exact committed entry", async (t) => {
	const { server, call, workspace } = await fixture(t);
	const made = await call("roam.session.create", { workspace, name: "Links" });
	assert.equal(made.url, null);
	assert.equal(made.url_reason, "no_public_base");
	const { session, conversation } = made;
	const base = "https://relay.example/pi/one";
	await relay(server, base);
	const path = `${base}/at/w/${session}`;
	assert.equal((await call("roam.session.inspect", { session })).url, `${path}?app=pi.coding.app`);
	const { document } = await call("roam.document.create", { workspace, name: "Above" });
	const page = await call("roam.document.read", { workspace: session, document });
	assert.equal(page.url, `${path}/t/${document}?app=pi.coding.app`);
	assert.equal(page.session_url, `${path}/-/~thing/${document}?app=pi.coding.app`);
	const list = await call("roam.thing.list", { workspace: session, inherited: true });
	assert.equal(list.things.find((r: { thing: string }) => r.thing === document).url, page.url);
	assert.equal((await server.workers(ctx))[session], undefined);
	const target = { session, conversation };
	await call("roam.conversation.send", { ...target, text: "Route marker", mode: "chat", request_id: "marker" });
	const { entries } = await call("roam.conversation.read", target);
	const { entry } = entries[0];
	assert.equal(
		(await call("roam.conversation.read", { ...target, entry })).url,
		`${path}/-/~c/${conversation}/~entry/${entry}?app=pi.coding.app`,
	);
});

test("arrival escapes segments without normalizing dots or splitting keys", () => {
	assert.equal(
		arrival("https://example.org", "a:b", ["-", "a/b ?#%"]).url,
		"https://example.org/at/w/a:b/-/a%2Fb%20%3F%23%25",
	);
	for (const bad of ["", ".", "..", "\ud800"]) assert.equal(arrival("https://example.org", "id", [bad]).url, null);
});

// Test-only oracle from the pinned 1.12.0 dev dependency. No private import in the plugin.
test("Roam atPath and codingRoute round-trip main and worker entry targets", async () => {
	const root = new URL("../node_modules/@earendil-works/pi-roam/", import.meta.url);
	const { atPath, routeOf } = await import(new URL("dist/src/api/v1/web/route.js", root).href);
	const { codingRoute } = await import(new URL("plugins/coding/app-route.ts", root).href);
	const workspace = "00000000-0000-7000-8000-000000000001";
	const target = { kind: "workspace", workspace };
	const face = { kind: "app", app: "pi.coding.app" };
	for (const conversation of ["1", "2"]) {
		const piece = ["~c", conversation, "~entry", "42"];
		const url = arrival("https://example.org", workspace, ["-", ...piece], true).url!;
		assert.equal(url, `https://example.org${atPath({ kind: "at", target, face, piece })}`);
		assert.deepEqual(codingRoute.parse(routeOf(url).piece).value, { kind: "message", conversation, entry: 42 });
		assert.equal(codingRoute.parse(piece.slice(0, 2)).value.kind, "main");
	}
	for (const bad of ["0", "01", "1e1", "9007199254740992"])
		assert.equal(codingRoute.parse(["~c", "2", "~entry", bad]), undefined);
});

test("Thing links select Coding only in projects or sessions", async (t) => {
	const { server, call, workspace } = await fixture(t);
	const base = "https://relay.example";
	await relay(server, base);
	const global = await call("roam.board.create", { workspace, name: "Global board" });
	assert.equal(global.url, `${base}/at/w/${workspace}/t/${global.board}`);
	const { workspace: project } = await call("roam.project.create", {
		workspace,
		name: "Coding project",
		folder: server.home,
	});
	const board = await call("roam.board.create", { workspace: project, name: "Project board" });
	const url = `${base}/at/w/${project}/t/${board.board}?app=pi.coding.app`;
	assert.equal(board.url, url);
	assert.equal((await call("roam.board.read", { workspace: project, board: board.board })).url, url);
	const list = await call("roam.thing.list", { workspace: project });
	assert.equal(list.things.find((r: { thing: string }) => r.thing === board.board).url, url);
});

test(
	"project Thing arrival opens actual Coding canvas; Global remains app-neutral",
	{ skip: BROWSER_SKIP },
	async (t) => {
		const { server, call, workspace, owner } = await fixture(t);
		await relay(server, "https://relay.example");
		const { workspace: project } = await call("roam.project.create", {
			workspace,
			name: "Coding project",
			folder: server.home,
		});
		const board = await call("roam.board.create", { workspace: project, name: "Project board" });
		const global = await call("roam.board.create", { workspace, name: "Global board" });
		const issued = await server.host.root(
			async (c) =>
				(await c.get(SignIns, {})).issue(
					{
						person: owner.person,
						name: owner.name,
						provider: "test",
						subject: owner.person,
						label: "browser test",
						kind: "browser",
					},
					c,
				),
			ctx,
		);
		const browser = await Browser.start();
		t.after(() => browser.close());
		const origin = `http://127.0.0.1:${server.port}`;
		await browser.open(`${origin}/_pi-roam/signed-in`);
		await browser.size(DESKTOP);
		await browser.evaluate(
			`localStorage.setItem(${JSON.stringify(SIGN_IN_STORAGE)}, ${JSON.stringify(issued.token)})`,
		);
		const projectURL = new URL(board.url);
		assert.equal(projectURL.searchParams.get("app"), "pi.coding.app");
		await browser.open(origin + projectURL.pathname + projectURL.search);
		await browser.wait('Boolean(document.querySelector("[data-canvas-surface]"))');
		assert.ok(await browser.evaluate('Boolean(document.querySelector("[data-coding-row]"))'));
		const globalURL = new URL(global.url);
		assert.equal(globalURL.searchParams.get("app"), null);
		await browser.open(origin + globalURL.pathname + globalURL.search);
		await browser.wait('Boolean(document.querySelector("[data-canvas-surface]"))');
	},
);
