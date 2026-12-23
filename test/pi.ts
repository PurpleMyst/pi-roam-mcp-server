import { copyFile, cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { BACKGROUND_CONTEXT as ctx, type PersonId } from "@earendil-works/pi-roam/v1";
import {
	owner,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { control } from "../control.ts";

export const root = resolve(import.meta.dirname, "..");
// A plugin may not contain other plugins: stage only the deliverable, not node_modules with Roam's own copies.
export async function startPi(t: TestContext, plugins: string[] = []) {
	const staged = await mkdtemp(join(tmpdir(), "roam-mcp-"));
	t.after(() => rm(staged, { recursive: true, force: true }));
	for (const name of await readdir(root))
		if (name.endsWith(".ts") || ["plugin.json", "package.json", "README.md"].includes(name))
			await copyFile(join(root, name), join(staged, name));
	await cp(join(root, "docs"), join(staged, "docs"), { recursive: true });
	return testServer({ plugins: [staged, TEST_MODEL_PROVIDER, ...plugins], idleMs: 5000 }, ctx);
}
export async function connectTo(server: TestServer, alias: string, name: string) {
	const info = await control(server.dataDir, { action: "create", alias, name });
	const authorization = (await readFile(info.authorizationFile, "utf8")).trim();
	const url = info.url as string;
	let seq = 0;
	function post(body: unknown, headers: Record<string, string> = {}) {
		return fetch(url, {
			method: "POST",
			headers: { authorization, "content-type": "application/json", ...headers },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(60000),
		});
	}
	async function rpc(method: string, params: Record<string, unknown> = {}) {
		const response = await post({ jsonrpc: "2.0", id: ++seq, method, params });
		if (!response.ok) throw new Error(`HTTP ${response.status} for ${method}`);
		return JSON.parse(await response.text());
	}
	async function call(name: string, args: Record<string, unknown> = {}) {
		const { result, error } = await rpc("tools/call", { name, arguments: args });
		if (error) throw new Error(error.message);
		if (result.isError) throw new Error(result.content[0].text);
		return result.structuredContent ?? JSON.parse(result.content[0].text);
	}
	return { person: info.person as PersonId, authorization, url, post, call, rpc };
}
export async function fixture(t: TestContext, plugins: string[] = []) {
	const server = await startPi(t, plugins);
	t.after(() => server.close(ctx));
	const store = await thingsStore(server.host, ctx);
	return {
		server,
		store,
		workspace: store.pi,
		owner: await owner(server, ctx),
		...(await connectTo(server, "reviewer", "Reviewer")),
	};
}
