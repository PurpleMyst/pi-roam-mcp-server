import assert from "node:assert/strict";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { control } from "../control.ts";
import { fixture, root } from "./pi.ts";

test("one connector sees contribution install, replacement and removal without stale dispatch", async (t) => {
	const { server, call, rpc, person, workspace } = await fixture(t);
	const names = async () => (await rpc("tools/list")).result.tools.map((entry: { name: string }) => entry.name);
	const name = "sample.workspace.read";
	const preview = "sample.board.preview";
	assert.ok(!(await names()).includes(name));
	// Chord sorts by folder path, not manifest name. This must precede the bridge.
	const dir = join(server.userRoot, "aaa-sample");
	const pkg = join(dir, "node_modules", "pi-roam-mcp-server");
	await mkdir(pkg, { recursive: true });
	for (const file of ["package.json", "contributions.ts"]) await copyFile(join(root, file), join(pkg, file));
	await writeFile(join(dir, "package.json"), JSON.stringify({ dependencies: { "pi-roam-mcp-server": "*" } }));
	await writeFile(
		join(dir, "plugin.json"),
		JSON.stringify({
			name: "aaa.sample",
			title: "Sample",
			version: "1",
			description: "Tools for tests.",
			default: "on",
		}),
	);
	const load = async (version: number) => {
		await writeFile(
			join(dir, "server.ts"),
			`
			import { defineFacet, obj, str, Workspace, WorkspaceId } from "@earendil-works/pi-roam/v1";
			import { BoardKind } from "@earendil-works/pi-roam/v1/canvas";
			import { McpTools, tool } from "pi-roam-mcp-server/contributions";
			const read = tool({name:"${name}",description:"Read as the caller",input:obj({workspace: WorkspaceId}),
				async run({workspace},{ctx,who,refuse}){
					const place = await ctx.get(Workspace,{workspace});
					if (!place.info.value.present) refuse("Not visible");
					return { person:ctx.principal.person, name:who.name, version:${version} };
				}});
			const picture = tool({
				name:"${preview}", description:"Show a sample swatch", readOnly:true,
				target:{kind: BoardKind, tick:"read"}, input:obj({color:str()}),
				async run({color},call) {
					if (color === "error") throw new Error("internal details");
					if (color !== "blue") call.refuse("Unknown color");
					return call.picture({color},"iVBORw0KGgo=");
				}
			});
			export default defineFacet((_host,self) => self.contribute(McpTools,[
				read, picture, {...read,name:"roam.person.self"}, {...read,input:str()},
				{...read,name:undefined}, {...read,name:"bad.target",target:{}}
			]));
		`,
		);
		await server.apply(ctx);
	};
	await load(1);
	assert.equal((await names()).filter((n: string) => n === name).length, 1);
	assert.ok((await names()).every((n: string) => n && n !== "bad.target"));
	assert.deepEqual(await call(name, { workspace }), { person, name: "Reviewer", version: 1 });
	assert.deepEqual(await call("roam.person.self"), { person, name: "Reviewer" });
	assert.match(JSON.stringify(server.errors), /roam.person.self.*contributed twice/);
	assert.match(JSON.stringify(server.errors), /Invalid MCP tool/);
	await assert.rejects(call(name, { workspace, extra: true }), /Invalid arguments/);
	await assert.rejects(call(name, { workspace: "missing" }));
	const { board } = await call("roam.board.create", { workspace, name: "Samples" });
	const offers = async () => (await call("roam.thing.describe", { workspace, thing: board })).tools;
	assert.ok((await offers()).includes(preview));
	await assert.rejects(call(preview, { color: "red" }), /Unknown color/);
	await assert.rejects(call(preview, { color: "error" }), /outcome unknown/);
	const { result } = await rpc("tools/call", { name: preview, arguments: { color: "blue" } });
	assert.deepEqual(result.structuredContent, { color: "blue" });
	assert.deepEqual(result.content, [
		{ type: "text", text: '{"color":"blue"}' },
		{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
	]);
	const { activity } = await control(server.dataDir, { action: "activity" });
	assert.deepEqual(
		activity.filter((row) => row.person === person && row.operation === preview).map((row) => row.ok),
		[false, false, true],
	);
	await load(2);
	assert.equal((await call(name, { workspace })).version, 2);
	const { plugins } = (await server.host.registry(ServerRuntime, ctx)).value;
	for (const plugin of ["aaa.sample", "pi.canvas"]) {
		for (const on of [false, true]) {
			await plugins.change({ kind: "switch", request: { plugins: [plugin], on } }, ctx);
			const listed = await names();
			assert.equal(listed.includes(preview), on);
			if (!on) await assert.rejects(call(preview), /Unknown tool/);
			assert.equal(listed.includes(name), on || plugin !== "aaa.sample");
			if (plugin === "aaa.sample") assert.equal((await offers()).includes(preview), on);
			for (const id of ["roam.board.create", "roam.board.read", "roam.board.add"]) {
				assert.equal(listed.includes(id), on || plugin !== "pi.canvas", id);
				if (!listed.includes(id)) await assert.rejects(call(id), /Unknown tool/);
			}
			assert.equal((await call("roam.person.self")).person, person);
		}
	}
});
