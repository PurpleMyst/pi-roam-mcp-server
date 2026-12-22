import assert from "node:assert/strict";
import { test } from "node:test";
import { McpClient, STATELESS_PROTOCOL_VERSION, StreamableHttpTransport } from "@earendil-works/pi-roam/v1/server";
import { control } from "../control.ts";
import { fixture } from "./pi.ts";

test("Roam MCP client discovers tools and events on classic and stateless protocols", async (t) => {
	const { post, url, authorization, person, server, workspace, call } = await fixture(t);
	for (const protocol of ["auto", STATELESS_PROTOCOL_VERSION] as const) {
		const client = new McpClient({ name: "roam-test", version: "1", protocol });
		try {
			const init = await client.connect(
				new StreamableHttpTransport({ url, headers: { Authorization: authorization } }),
			);
			assert.ok("events" in init.capabilities);
			assert.equal(init.protocolVersion, protocol === "auto" ? "2025-11-25" : STATELESS_PROTOCOL_VERSION);
			const tools = await client.listTools();
			assert.ok(tools.find((t) => t.name === "roam_read")?.annotations?.readOnlyHint);
			assert.equal(tools.find((t) => t.name === "roam_exec")?.annotations?.readOnlyHint, false);
			const events = await client.request<{ events: Array<{ name: string }> }>("events/list", {});
			assert.equal(events.events[0].name, "roam.session.updated");
			const me = await client.callTool("roam_whoami", {});
			assert.deepEqual(me.structuredContent, { person, name: "Reviewer" });
		} finally {
			await client.close();
		}
	}
	// An id-less call and a stateless call with a forged tool header must not mutate anything.
	const command = {
		jsonrpc: "2.0",
		method: "tools/call",
		params: { name: "roam_create", arguments: { workspace, name: "Do not execute" } },
	};
	assert.equal((await post(command)).status, 202);
	const headers = {
		"mcp-protocol-version": STATELESS_PROTOCOL_VERSION,
		"mcp-method": "tools/call",
		"mcp-name": "roam_whoami",
	};
	const _meta = {
		"io.modelcontextprotocol/protocolVersion": STATELESS_PROTOCOL_VERSION,
		"io.modelcontextprotocol/clientInfo": { name: "m", version: "1" },
		"io.modelcontextprotocol/clientCapabilities": {},
	};
	const res = await post({ ...command, id: 12, params: { ...command.params, _meta } }, headers);
	assert.equal(res.status, 400);
	assert.equal(((await res.json()) as { error: { code: number } }).error.code, -32020);
	assert.equal((await call("roam_sessions")).total, 0);
	const trail = await control(server.dataDir, { action: "activity" });
	assert.equal(
		trail.activity.filter((row) => row.person === person && row.operation === "roam_whoami" && row.ok).length,
		2,
	);
	assert.ok(!JSON.stringify(trail).includes("Do not execute"));
	assert.ok(!JSON.stringify(trail).includes("roam_create"));
});
