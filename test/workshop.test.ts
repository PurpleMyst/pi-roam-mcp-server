// MCP through the real person and machine admissions, on the fixture server's temporary home only.
import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context, SIGN_IN_STORAGE, until } from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { FILES_PAGE, FolderListing } from "@earendil-works/pi-roam/v1/files";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { BROWSER_SKIP, Browser, DESKTOP } from "@earendil-works/pi-roam/v1/testing";
import { control } from "../control.ts";
import { relay } from "./address.ts";
import { fixture } from "./pi.ts";

async function workshop(t: TestContext) {
	const { server, workspace, owner, person, store, call } = await fixture(t);
	const folder = join(server.home, "small project");
	await mkdir(folder);
	const by = { kind: "person", person: owner.person } as const;
	const { session, location } = await server.host.root(async (ctx) => {
		const one = await ctx.get(OneThing, { kind: ThisDevice.name });
		// This device implements the machine interface.
		const machine = (await until(one.thing, (id) => id !== "", ctx)) as MachineId;
		const location = { machine, folder };
		const input = { location: { kind: "folder", location }, shared: true } as const;
		const made = await makeWorkspace(
			await ctx.get(Things, {}),
			SessionWorkspace,
			{ workspace, name: "Workshop", by, input },
			ctx,
		);
		return { session: made.workspace, location };
	}, context);
	const grant = { party: { kind: "person", person }, source: { kind: "manual" }, by } as const;
	const role = (role: "editor" | "participant" | "none") =>
		store.setRole({ workspace: session, role, ...grant }, context);
	const machineRole = (role: "viewer" | "none") =>
		store.setRole({ workspace, thing: location.machine, role, ...grant }, context);
	return { call, session, location, role, machineRole, home: server.home, server, owner };
}

test("roam.shell.exec targets the main folder and returns nonzero exits, bounded output and timeouts", async (t) => {
	const { call, session, location, home, server } = await workshop(t);
	const result = await call("roam.shell.exec", {
		session,
		expected_location: location,
		command: "pwd; printf 'problem' >&2; exit 7",
	});
	assert.equal(result.exit_code, 7);
	assert.ok(result.output.includes(location.folder));
	assert.ok(result.output.includes("problem"));
	assert.equal(result.omitted_bytes, 0);
	await assert.rejects(
		call("roam.shell.exec", { session, command: "pwd", expected_location: { ...location, folder: home } }),
		/location changed/,
	);
	await assert.rejects(call("roam.shell.exec", { session, command: "pwd", timeout_seconds: 9999 }));
	// The 16 KiB boundary falls inside a four-byte character: don't emit a broken prefix.
	const tail = await call("roam.shell.exec", { session, command: "printf '%020000d🌿%016380dEND' 0 0" });
	assert.equal(tail.output.length, 16383);
	assert.ok(tail.output.endsWith("END"));
	assert.equal(tail.omitted_bytes, 20004);
	const timeout = await call("roam.shell.exec", { session, command: "sleep 5", timeout_seconds: 1 });
	assert.equal(timeout.timed_out, true);
	assert.equal(timeout.exit_code, null);
	const audit = (await control(server.dataDir, { action: "activity", query: { operation: "roam.shell.exec" } }))
		.activity;
	assert.deepEqual(
		audit.map(({ result }) => result),
		["exit_nonzero", "none", "none", "success", "timeout"],
	);
	assert.equal(audit[0].target?.session, session);
	assert.equal(audit[0].target?.machine, location.machine);
	assert.equal(audit[1].reason, "location_changed");
	assert.equal(audit[2].reason, "invalid_args");
	assert.equal(audit[2].target, undefined);
	assert.equal(audit[3].omitted_bytes, 20004);
	assert.ok(!JSON.stringify(audit).includes("printf") && !JSON.stringify(audit).includes(location.folder));
});

test("roam.file.list finds new entries beyond the first native page while another person keeps Files open", async (t) => {
	const {
		call,
		session,
		location: { machine, folder },
		server,
		owner,
	} = await workshop(t);
	for (let index = 0; index < FILES_PAGE; index++) await writeFile(join(folder, String(index)), "");
	await server.host.root(
		async (ctx) => {
			const pane = await ctx.get(FolderListing, {
				workspace: session,
				machine,
				path: folder,
				folders: false,
				hidden: false,
				screen: "open-pane",
			});
			const open = await pane.entries.watch(ctx);
			try {
				await writeFile(join(folder, "z-last"), "fresh");
				const page = await call("roam.file.list", { session, offset: FILES_PAGE });
				assert.deepEqual(page.entries, [{ name: "z-last", kind: "file", size: 5 }]);
			} finally {
				await open.stop();
			}
		},
		context,
		{ principal: owner },
	);
});

test("losing machine Use keeps native in-folder Reads only; losing session access hides everything", async (t) => {
	const {
		call,
		session,
		location: { folder },
		home,
		role,
		machineRole,
	} = await workshop(t);
	await writeFile(join(folder, "message.txt"), "A🌿B");
	await writeFile(join(folder, "raw"), new Uint8Array([0]));
	await writeFile(join(home, "outside"), "out of scope");
	await symlink(join(home, "outside"), join(folder, "link"));
	assert.equal((await call("roam.file.read", { session, path: "link" })).text, "out of scope");
	assert.equal((await call("roam.shell.exec", { session, command: "pwd" })).exit_code, 0);
	// Use inherited from Global alone is not enough to run commands through a read-only session.
	await role("participant");
	await assert.rejects(call("roam.shell.exec", { session, command: "pwd" }), /Editor/);
	await machineRole("viewer");
	const files = await call("roam.file.list", { session, limit: 1 });
	assert.equal(files.folder, folder);
	assert.deepEqual(
		files.entries.map((entry: { kind: string }) => entry.kind),
		["symlink"],
	);
	const rest = await call("roam.file.list", { session, offset: files.next_offset });
	assert.deepEqual(
		rest.entries.map((entry: { name: string }) => entry.name),
		["message.txt", "raw"],
	);
	await mkdir(join(folder, "message-folder"));
	const directories = await call("roam.file.search", { session, query: "message", only: "folders" });
	assert.deepEqual(
		directories.files.map((hit: { path: string }) => hit.path),
		["message-folder"],
	);
	const hits = await call("roam.file.search", { session, query: "message.txt" });
	assert.equal(hits.folder, folder);
	assert.equal(hits.files[0].path, "message.txt");
	await assert.rejects(call("roam.file.search", { session, path: "..", query: "outside" }), /unavailable/);
	const first = await call("roam.file.read", { session, path: hits.files[0].path, limit: 2 });
	assert.equal(first.text, "A🌿");
	assert.equal((await call("roam.file.read", { session, path: "message.txt", offset: first.next_offset })).text, "B");
	await assert.rejects(call("roam.file.read", { session, path: "raw" }), /UTF-8/);
	await assert.rejects(call("roam.file.list", { session, path: ".." }), /unavailable/);
	for (const path of ["../outside", "link"])
		await assert.rejects(call("roam.file.read", { session, path }), /unavailable/);
	// Editor alone cannot override being removed from the machine.
	await role("editor");
	await machineRole("none");
	await assert.rejects(call("roam.shell.exec", { session, command: "pwd" }), /Use/);
	await assert.rejects(call("roam.file.read", { session, path: "message.txt" }), /unavailable/);
	await role("none");
	await assert.rejects(call("roam.file.list", { session }), /Session unavailable/);
	await assert.rejects(call("roam.file.read", { session, path: "message.txt" }), /Session unavailable/);
	await assert.rejects(call("roam.shell.exec", { session, command: "pwd" }), /Session unavailable/);
});

test("file.inspect exposes native viewer targets under Read without reading content", async (t) => {
	const { call, session, location, home, role, machineRole, server } = await workshop(t);
	const { machine, folder } = location;
	const png = join(folder, "image #1.png");
	await writeFile(png, new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
	await writeFile(join(folder, "large.txt"), Buffer.alloc(1048577, 65));
	await writeFile(join(home, "outside"), "private");
	await symlink(join(home, "outside"), join(folder, "link"));
	await symlink(png, join(folder, "image-link"));
	await role("participant");
	await machineRole("viewer");
	await relay(server, "https://relay.example/pi/one");
	const image = await call("roam.file.inspect", { session, path: "image #1.png", expected_location: location });
	assert.equal(image.kind, "file");
	assert.equal(image.path, png);
	assert.equal(image.size, 8);
	assert.ok(image.modified > 0);
	assert.equal(image.folder, folder);
	assert.equal((await call("roam.file.inspect", { session, path: "image-link" })).path, png);
	assert.equal((await call("roam.file.inspect", { session, path: "large.txt" })).size, 1048577);
	const dir = await call("roam.file.inspect", { session, path: "." });
	assert.equal(dir.kind, "directory");
	const root = new URL("../node_modules/@earendil-works/pi-roam/", import.meta.url);
	const { routeOf } = await import(new URL("dist/src/api/v1/web/route.js", root).href);
	const { filesRoute, filesPaneRoute } = await import(new URL("plugins/files/spot.ts", root).href);
	// Strip relay prefix for the browser's native route parser.
	const native = (url: string) => routeOf(url.replace("/pi/one/at/", "/at/")).piece;
	const imageRoute = native(image.url);
	assert.deepEqual(imageRoute.slice(0, 2), ["~side", "pi.files.file"]);
	assert.deepEqual(filesRoute.parse(imageRoute.slice(2)).value, { machine, path: png });
	const folderRoute = native(dir.url);
	assert.deepEqual(folderRoute.slice(0, 2), ["~side", "pi.files.pane"]);
	assert.deepEqual(filesPaneRoute.parse(folderRoute.slice(2)).value, { spot: { machine, path: folder } });
	await assert.rejects(call("roam.file.inspect", { session, path: "link" }), /Path unavailable/);
	await assert.rejects(call("roam.file.inspect", { session, path: "missing" }), /Path unavailable/);
	await assert.rejects(
		call("roam.file.inspect", { session, path: "image #1.png", expected_location: { ...location, folder: home } }),
		/location changed/,
	);
});

test("file.read revision guards Unicode paging and same-size edits", async (t) => {
	const { call, session, location } = await workshop(t);
	const path = join(location.folder, "message.txt");
	await writeFile(path, "A🌿B");
	const first = await call("roam.file.read", { session, path: "message.txt", limit: 2, expected_location: location });
	assert.equal(first.text, "A🌿");
	assert.equal(first.path, path);
	assert.equal(first.folder, location.folder);
	assert.equal(first.offset, 0);
	assert.equal(first.next_offset, 2);
	assert.match(first.revision, /^[0-9a-f]{64}$/);
	const args = { session, path: "message.txt", offset: first.next_offset, expected_revision: first.revision };
	const second = await call("roam.file.read", args);
	assert.equal(second.text, "B");
	assert.equal(second.revision, first.revision);
	await writeFile(path, "A🌿C");
	await assert.rejects(call("roam.file.read", args), /File changed between pages/);
	const revised = await call("roam.file.read", { session, path: "message.txt" });
	assert.notEqual(revised.revision, first.revision);
	assert.equal(revised.size, first.size);
	assert.equal((await call("roam.file.read", { session, path: "message.txt", offset: 2 })).text, "C");
});

test("file.inspect image viewer opens in a native browser", { skip: BROWSER_SKIP }, async (t) => {
	const { call, session, location, owner, server } = await workshop(t);
	const path = join(location.folder, "pixel #1.png");
	await writeFile(
		path,
		Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR9sAAAAASUVORK5CYII=",
			"base64",
		),
	);
	await relay(server, "https://relay.example");
	const result = await call("roam.file.inspect", { session, path });
	assert.ok(result.url);
	const issued = await server.host.root(
		async (ctx) =>
			(await ctx.get(SignIns, {})).issue(
				{
					person: owner.person,
					name: owner.name,
					provider: "test",
					subject: owner.person,
					label: "browser test",
					kind: "browser",
				},
				ctx,
			),
		context,
	);
	const browser = await Browser.start();
	t.after(() => browser.close());
	const origin = "http://127.0.0.1:" + server.port;
	await browser.open(origin + "/_pi-roam/signed-in");
	await browser.size(DESKTOP);
	await browser.evaluate(`localStorage.setItem(${JSON.stringify(SIGN_IN_STORAGE)}, ${JSON.stringify(issued.token)})`);
	const native = new URL(result.url);
	await browser.open(origin + native.pathname + native.search);
	await browser.wait(
		`Array.from(document.querySelectorAll("[data-files-file]")).some(el=>el.getAttribute("data-files-file")===${JSON.stringify(path)} && Array.from(el.querySelectorAll("img")).some(img=>img.complete && img.naturalWidth===1))`,
	);
});
