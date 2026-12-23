// Optional real OpenAI tunnel-client checks. All HTTP (including the poller) stays on loopback.

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { McpClient, STATELESS_PROTOCOL_VERSION, StreamableHttpTransport } from "@earendil-works/pi-roam/v1/server";
import { control } from "../control.ts";
import { openTunnelHop } from "../tunnel-http.ts";
import { fixture, root } from "./pi.ts";

const binary = process.env.ROAM_MCP_TEST_CLIENT;
const skip = binary ? false : "set ROAM_MCP_TEST_CLIENT to the tunnel-client 0.0.23 executable";
async function waitFor<T>(check: () => Promise<T | undefined>): Promise<T> {
	for (let n = 0; n < 100; n++) {
		const result = await check();
		if (result !== undefined) return result;
		await delay(120);
	}
	throw new Error("Local test tunnel did not become ready.");
}

test("real proxy discovers, injects only on the last hop and calls as the correct person", { skip }, async (t) => {
	const { server, url, person, authorization } = await fixture(t);
	const dir = server.dataDir;
	const file = join(dir, "dev.url");
	await using hop = await openTunnelHop(url, authorization);
	const child = spawn(
		resolve(binary!),
		["dev", "proxy", "--mcp-server-url", hop.binding, "--url-file", file, "--duration", "60s"],
		{
			env: {
				HOME: dir,
				PATH: "/usr/bin:/bin",
				MCP_OAUTH_DISCOVERY: "disabled",
			},
			stdio: "ignore",
		},
	);
	const end = once(child, "close");
	t.after(async () => {
		child.kill();
		await end;
	});
	const proxy = await waitFor<string>(async () => {
		if (child.exitCode !== null) throw new Error("Proxy exited early");
		const data = await readFile(file, "utf8").catch(() => undefined);
		return data ? JSON.parse(data).mcp_url : undefined;
	});
	assert.equal(new URL(proxy).hostname, "127.0.0.1");
	for (const version of ["2025-03-26", "2025-06-18", "2025-11-25"]) {
		const init = await fetch(proxy, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
			body: JSON.stringify({
				id: 1,
				jsonrpc: "2.0",
				method: "initialize",
				params: { protocolVersion: version, clientInfo: { name: "probe", version: "1" }, capabilities: {} },
			}),
		});
		assert.equal(init.status, 200);
		const result = ((await init.json()) as { result: { protocolVersion: string; capabilities: { events: unknown } } })
			.result;
		assert.equal(result.protocolVersion, version);
		assert.ok(result.capabilities.events);
	}
	const client = new McpClient({ name: "roam-test", version: "1", protocol: STATELESS_PROTOCOL_VERSION });
	try {
		await client.connect(new StreamableHttpTransport({ url: proxy }));
		assert.ok((await client.listTools()).some((t) => t.name === "roam.conversation.read"));
		assert.deepEqual((await client.callTool("roam.person.self", {})).structuredContent, { person, name: "Reviewer" });
		const listing = await client.request<{ events: { name: string }[] }>("events/list", {});
		assert.equal(listing.events[0].name, "roam.session.updated");
	} finally {
		await client.close();
	}
});

test("managed tunnel isolates caller headers and stops on disconnect", { skip }, async (t) => {
	const { server, person, post } = await fixture(t);
	const origin = "https://chatgpt.com";
	const discover = { id: 1, jsonrpc: "2.0", method: "server/discover", params: {} };
	// Pi must keep rejecting cross-origin requests on the ordinary HTTP interface.
	assert.equal((await post(discover, { origin })).status, 403);
	const calls = [
		{ jsonrpc: discover, headers: { Origin: [origin] } },
		{
			jsonrpc: { id: 2, jsonrpc: "2.0", method: "tools/call", params: { name: "roam.person.self", arguments: {} } },
			headers: { Authorization: ["Bearer unrelated"], "Sec-Fetch-Site": ["cross-site"] },
		},
	];
	const replies = new Map<
		string,
		{
			resp_code: number;
			resp_json: { result: { capabilities?: { tools: unknown }; structuredContent?: { person: string } } };
		}
	>();
	const dir = server.dataDir;
	const runtimeKey = "test-runtime-key-only-on-loopback";
	const id = "tunnel_12345678901234567890123456789012";
	let polls = 0;
	let wrongAuth = false;
	const stub = createServer(async (req, res) => {
		if (req.headers.authorization !== `Bearer ${runtimeKey}`) wrongAuth = true;
		if (req.method === "POST") {
			let data = "";
			for await (const chunk of req.setEncoding("utf8")) data += chunk;
			const reply = JSON.parse(data);
			replies.set(reply.request_id, reply);
			res.writeHead(200, { "content-type": "application/json" }).end('{"status":"ok"}');
			return;
		}
		if (req.url?.startsWith(`/v1/tunnels/${id}/poll?`)) {
			const call = calls[polls++];
			if (call) {
				const command = {
					request_id: String(call.jsonrpc.id),
					shard_token: "local",
					channel: "main",
					command_type: "jsonrpc",
					created_at: new Date().toISOString(),
					...call,
				};
				res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ commands: [command] }));
				return;
			}
		}
		req.resume();
		setTimeout(() => {
			res.writeHead(204);
			res.end();
		}, 100);
	});
	stub.listen(0, "127.0.0.1");
	await once(stub, "listening");
	t.after(() => {
		stub.close();
	});
	const address = stub.address();
	assert.ok(address && typeof address !== "string");
	// The wrapper changes exactly one parameter of the production child: the hosted poll address.
	const folder = join(dir, "roam-mcp");
	await symlink(resolve(binary!), join(folder, "local-client"));
	await writeFile(
		join(folder, "tunnel-client"),
		`#!/bin/sh\nexec ./local-client "$@" --control-plane.base-url http://127.0.0.1:${address.port}\n`,
		{ mode: 0o700 },
	);
	const file = join(dir, "key");
	await writeFile(file, runtimeKey, { mode: 0o600 });
	const { stdout, stderr } = await promisify(execFile)(process.execPath, [
		join(root, "cli.ts"),
		"--dir",
		dir,
		"tunnel",
		"reviewer",
		"--id",
		id,
		"--key-file",
		file,
	]);
	assert.ok(!(stdout + stderr).includes(runtimeKey));
	const info = await waitFor(async () => {
		const p = (await control(dir, { action: "status" })).peers[0];
		return p.health?.state === "online" ? p : undefined;
	});
	assert.equal(info.tunnel, id);
	const found = await waitFor(() => Promise.resolve(replies.get("1")));
	assert.equal(found.resp_code, 200);
	assert.ok(found.resp_json.result.capabilities?.tools);
	const who = await waitFor(() => Promise.resolve(replies.get("2")));
	assert.equal(who.resp_json.result.structuredContent?.person, person);
	assert.equal(wrongAuth, false);
	await control(dir, { action: "untunnel", alias: "reviewer" });
	await assert.rejects(stat(join(folder, "reviewer.key")));
	const final = polls;
	await delay(400);
	assert.equal(polls, final);
});
