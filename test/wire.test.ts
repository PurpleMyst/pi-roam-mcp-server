import assert from "node:assert/strict";
import { test } from "node:test";
import { McpClient, STATELESS_PROTOCOL_VERSION, StreamableHttpTransport } from "@earendil-works/pi-roam/v1/server";
import { control } from "../control.ts";
import { connectTo, fixture } from "./pi.ts";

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
			for (const entry of tools) assert.match(entry.name, /^roam\.[a-z_]+\.[a-z_]+$/);
			const hints = (name: string) => tools.find((t) => t.name === name)?.annotations;
			assert.equal(tools[0].name, "roam.person.self");
			assert.equal(tools.at(-1)?.name, "roam.shell.exec");
			const change = tools.findIndex((t) => !t.annotations?.readOnlyHint);
			assert.ok(tools.slice(change).every((t) => !t.annotations?.readOnlyHint));
			assert.equal(hints("roam.docs.list")?.openWorldHint, false);
			assert.equal(hints("roam.session.inspect")?.readOnlyHint, true);
			// Reading Persistent mode can resume a worker, just like opening a transcript.
			const mode = hints("roam.conversation.persistent_get");
			assert.equal(mode?.readOnlyHint, false);
			assert.equal(mode?.destructiveHint, false);
			assert.equal(mode?.openWorldHint, true);
			assert.equal(hints("roam.conversation.persistent_set")?.readOnlyHint, false);
			assert.equal(hints("roam.workspace.rename")?.destructiveHint, false);
			for (const name of ["thing.describe", "widget.state", "instructions.read", "board.read", "machine.list"])
				assert.equal(hints(`roam.${name}`)?.readOnlyHint, true, name);
			for (const name of ["widget.create", "widget.change_state", "board.create", "board.add"]) {
				const effect = hints(`roam.${name}`);
				assert.equal(effect?.readOnlyHint, false, name);
				assert.equal(effect?.idempotentHint, false, name);
				assert.equal(effect?.openWorldHint, name.startsWith("widget."), name);
				assert.equal(effect?.destructiveHint, name === "widget.change_state", name);
			}
			assert.deepEqual(
				tools.filter((t) => t.name.startsWith("roam.widget.")).map((t) => t.name),
				["roam.widget.state", "roam.widget.create", "roam.widget.change_state"],
			);
			assert.ok(!hints("roam.thing.invoke") && !hints("roam.board.clear"));
			// A transcript hold can resume the session worker, but doesn't delete anything.
			assert.equal(hints("roam.conversation.read")?.readOnlyHint, false);
			assert.equal(hints("roam.conversation.read")?.destructiveHint, false);
			assert.equal(hints("roam.shell.exec")?.destructiveHint, true);
			assert.equal(hints("roam.shell.exec")?.openWorldHint, true);
			const events = await client.request<{ events: Array<{ name: string }> }>("events/list", {});
			assert.equal(events.events[0].name, "roam.session.updated");
			const me = await client.callTool("roam.person.self", {});
			assert.deepEqual(me.structuredContent, { person, name: "Reviewer" });
		} finally {
			await client.close();
		}
	}
	// An id-less call and a stateless call with a forged tool header must not mutate anything.
	const command = {
		jsonrpc: "2.0",
		method: "tools/call",
		params: { name: "roam.session.create", arguments: { workspace, name: "Do not execute" } },
	};
	const notice = await post(command);
	assert.equal(notice.status, 202);
	assert.equal(await notice.text(), "");
	assert.doesNotMatch(notice.headers.get("content-type") ?? "", /html/);
	const badNotice = await post(command, { "mcp-protocol-version": "2099-01-01" });
	assert.equal(badNotice.status, 400);
	assert.equal(await badNotice.text(), "");
	assert.equal((await post(command, { "content-encoding": "gzip" })).status, 415);
	for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
		const rejected = await fetch(url, { method });
		assert.equal(rejected.status, 405, method);
		assert.equal(rejected.headers.get("allow"), "POST");
	}
	const headers = {
		"mcp-protocol-version": STATELESS_PROTOCOL_VERSION,
		"mcp-method": "tools/call",
		"mcp-name": "roam.person.self",
	};
	const _meta = {
		"io.modelcontextprotocol/protocolVersion": STATELESS_PROTOCOL_VERSION,
		"io.modelcontextprotocol/clientInfo": { name: "m", version: "1" },
		"io.modelcontextprotocol/clientCapabilities": {},
	};
	const res = await post({ ...command, id: 12, params: { ...command.params, _meta } }, headers);
	assert.equal(res.status, 400);
	assert.equal(((await res.json()) as { error: { code: number } }).error.code, -32020);
	assert.equal((await call("roam.session.list")).total, 0);
	const trail = await control(server.dataDir, { action: "activity" });
	assert.equal(
		trail.activity.filter((row) => row.person === person && row.operation === "roam.person.self" && row.ok).length,
		2,
	);
	assert.ok(!JSON.stringify(trail).includes("Do not execute"));
	assert.ok(!JSON.stringify(trail).includes("roam.session.create"));
});

test("stateless discovery, complete results and metadata checks work without an initialize handshake", async (t) => {
	const { post, rpc, workspace } = await fixture(t);
	const version = STATELESS_PROTOCOL_VERSION;
	const protocol = { "io.modelcontextprotocol/protocolVersion": version };
	const meta = { ...protocol, "io.modelcontextprotocol/clientCapabilities": {} };
	async function request(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
		const response = await post(
			{ jsonrpc: "2.0", id: 1, method, params: { _meta: meta, ...params } },
			{
				"mcp-protocol-version": version,
				"mcp-method": method,
				...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
				...headers,
			},
		);
		return { status: response.status, ...JSON.parse(await response.text()) };
	}
	for (const method of ["server/discover", "tools/list"]) {
		const { result } = await request(method);
		assert.equal(result.resultType, "complete");
		assert.equal(result.cacheScope, "private");
		assert.equal(result.ttlMs, 0);
	}
	const classic = "2025-11-25";
	const classicPing = await request(
		"ping",
		{ _meta: { "io.modelcontextprotocol/protocolVersion": classic } },
		{ "mcp-protocol-version": classic },
	);
	assert.deepEqual(classicPing.result, {});
	const badName = await request("tools/call", { name: 4 });
	assert.equal(badName.status, 400);
	assert.equal(badName.error.code, -32602);
	const requested = "2099-01-01";
	const unsupported = await request(
		"server/discover",
		{
			_meta: { ...meta, "io.modelcontextprotocol/protocolVersion": requested },
		},
		{ "mcp-protocol-version": requested },
	);
	assert.equal(unsupported.status, 400);
	assert.equal(unsupported.error.code, -32022);
	assert.equal(unsupported.error.data.requested, requested);
	assert.ok(unsupported.error.data.supported.includes(version));

	// Mcp-Name can be encoded. Compare the decoded value, not just the raw header.
	const encoded = "=?base64?cm9hbS5kb2NzLnJlYWQ=?=";
	const guide = await request(
		"tools/call",
		{ name: "roam.docs.read", arguments: { doc: "pi:pi-roam", section: "Roles" } },
		{ "mcp-name": encoded },
	);
	assert.equal(guide.status, 200);
	assert.match(guide.result.structuredContent.text, /^## Roles/);
	const mismatch = await request("tools/call", { name: "roam.session.list" }, { "mcp-name": encoded });
	assert.equal(mismatch.error.code, -32020);

	const create = { name: "roam.session.create", arguments: { workspace, name: "Never created" } };
	const missing = await request("tools/call", { ...create, _meta: protocol });
	assert.equal(missing.status, 400);
	assert.equal(missing.error.code, -32602);
	const failed = await request("tools/call", { ...create, arguments: { ...create.arguments, principal: "owner" } });
	assert.equal(failed.result.isError, true);
	assert.equal(failed.result.resultType, "complete");
	// Invalid paths can contain attacker-controlled keys, delimiters or misleading oneOf expectations.
	for (const [name, args, field] of [
		[create.name, { ...create.arguments, location: { machine: "X", folder: "/tmp" } }, "/location/kind"],
		[create.name, { ...create.arguments, model: { provider: "p", model: "m" } }, "/model/thinking"],
		[
			create.name,
			{ ...create.arguments, location: { kind: "scratch", machine: "X", "LEAK/me: missing": "LEAK" } },
			"/location (unknown field)",
		],
		[
			"roam.document.edit",
			{
				document: "x",
				edits: [
					{ old: "x", new: "y" },
					{ old: "x", new: 42 },
				],
			},
			"/edits/1/new",
		],
		["roam.conversation.send", { session: "s", mode: "LEAK", text: "X", request_id: "abc" }, "/mode"],
		["roam.conversation.send", { session: "s", text: "X", request_id: " abc" }, "/request_id"],
		["roam.conversation.send", { session: "s", text: "X", request_id: "abc\n" }, "/request_id"],
	] as const) {
		const invalid = await request("tools/call", { name, arguments: args });
		assert.equal(invalid.result.isError, true);
		const message = invalid.result.content[0].text;
		assert.ok(message.includes(field), message);
		assert.doesNotMatch(message, /LEAK|queue|expected "/);
	}
	assert.doesNotMatch(failed.result.content[0].text, /principal|owner/);
	const listed = await request("tools/call", { name: "roam.session.list" });
	assert.equal(listed.result.resultType, "complete");
	assert.equal(listed.result.structuredContent.total, 0);
	assert.equal(listed.result.ttlMs, undefined);
	const unknown = await request("unknown/method");
	assert.equal(unknown.status, 404);
	assert.equal(unknown.error.code, -32601);
	assert.equal((await rpc("tools/list")).result.resultType, undefined);
});

test("a rate-limited write is refused before dispatch, independently of another person", async (t) => {
	const first = await fixture(t);
	const second = await connectTo(first.server, "second", "Second");
	// Exercise the advertised burst and refill through MCP, independent of host speed.
	let time = Math.floor(performance.now());
	const clock = t.mock.method(performance, "now", () => time);
	try {
		await first.rpc("events/list");
		for (let i = 0; i < 119; i++) await first.call("roam.person.self");
		const activity = () => control(first.server.dataDir, { action: "activity" });
		const before = await activity();
		const write = { workspace: first.workspace, name: "Not queued" };
		await assert.rejects(first.call("roam.session.create", write), /Call not started/);
		for (const method of ["events/list", "events/subscribe", "events/unsubscribe"]) {
			const { error } = await first.rpc(method);
			assert.equal(error.code, -32000);
			assert.match(error.message, /Call not started/);
		}
		assert.deepEqual(await activity(), before);
		assert.equal((await second.call("roam.person.self")).person, second.person);
		assert.ok((await second.rpc("events/list")).result.events.length);
		time += 50;
		assert.equal((await first.call("roam.session.list")).total, 0);
	} finally {
		clock.mock.restore();
	}
});
