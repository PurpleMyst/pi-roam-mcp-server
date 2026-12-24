import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx, sessionOf } from "@earendil-works/pi-roam/v1";
import { AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ROOT_CONVERSATION, testModelProvider } from "@earendil-works/pi-roam/v1/testing";
import { fixture } from "./pi.ts";

test("list new-session chat models by provider and exact ID, without login data or typed models", async (t) => {
	const { call, workspace, server, owner, store } = await fixture(t);
	const list = (args = {}) => call("roam.model.list", { workspace, ...args });
	const empty = await list();
	assert.deepEqual(empty.models, []);
	assert.equal(empty.partial, false);
	const provider = await testModelProvider(
		server,
		{ workspace, by: owner, name: "Téam", script: ["not catalog data"] },
		ctx,
	);
	const first = await list({ limit: 1 });
	assert.deepEqual(first, {
		workspace,
		agents: "new",
		partial: false,
		total: 2,
		next_offset: 1,
		thinking_levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
		models: [
			{
				provider,
				provider_name: "Téam",
				model: "faux-1",
				name: "faux-1",
				reasoning: false,
				context_window: 128_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
	});
	const next = await list({ offset: first.next_offset });
	assert.equal(next.next_offset, undefined);
	assert.equal(next.models[0].model, "faux-thinking");
	assert.equal(next.models[0].reasoning, true);
	assert.deepEqual((await list({ query: "faux-1" })).models, first.models);
	assert.deepEqual((await list({ query: "tea THI" })).models, next.models);
	assert.deepEqual((await list({ query: "classifier" })).models, []);
	const reasoning = await list({ reasoning: true, limit: 1 });
	assert.deepEqual(reasoning.models, next.models);
	assert.equal(reasoning.total, 1);
	assert.equal(reasoning.next_offset, undefined);
	assert.deepEqual((await list({ reasoning: false })).models, first.models);
	assert.deepEqual((await list({ reasoning: false, query: "thinking" })).models, []);
	await store.remove({ workspace, thing: provider }, ctx);
	assert.deepEqual(await list(), empty);

	for (const args of [
		{},
		{ workspace, agents: "own" },
		{ workspace, query: 3 },
		{ workspace, reasoning: "true" },
		{ workspace, offset: -1 },
		{ workspace, limit: 101 },
	]) {
		await assert.rejects(call("roam.model.list", args), /Invalid arguments/);
	}
});

test("intersect agent offers with this person's provider Read; require a live, readable session", async (t) => {
	const { call, rpc, workspace, server, owner, store, person } = await fixture(t);
	const by = { kind: "person", person: owner.person } as const;
	const session = sessionOf(
		await store.makeWorkspace({ workspace, name: "Review", kind: SessionWorkspace.name, input: {}, by }, ctx),
	);
	const first = await testModelProvider(server, { workspace, by: owner, name: "Parent" }, ctx);
	const second = await testModelProvider(server, { workspace, by: owner, name: "Withheld" }, ctx);
	const local = await testModelProvider(server, { workspace: session, by: owner, name: "Local" }, ctx);
	const asPerson = { kind: "person", person } as const;
	const deny = { by, role: "none", source: { kind: "manual" } } as const;
	await store.setRole({ workspace, thing: first, party: { kind: "agent", session }, ...deny }, ctx);
	await store.setRole({ workspace, thing: second, party: asPerson, ...deny }, ctx);
	const parent = await call("roam.model.list", { workspace, query: "thinking" });
	assert.equal(parent.partial, true);
	assert.equal(parent.total, 1);
	assert.equal(parent.models[0].provider, first);
	const own = () => call("roam.model.list", { workspace: session, query: "thinking" });
	const result = await own();
	assert.equal(result.agents, "own");
	assert.equal(result.conversation, ROOT_CONVERSATION);
	assert.equal(result.partial, true);
	assert.equal(result.total, 1);
	assert.equal(result.models[0].provider, local);
	const shown = JSON.stringify(result);
	assert.ok(!shown.includes(second));
	assert.doesNotMatch(shown, /Withheld/);
	await store.setRole({ workspace, thing: second, party: asPerson, ...deny, role: "viewer" }, ctx);
	const restored = await own();
	assert.equal(restored.partial, false);
	assert.deepEqual(
		restored.models.map((row: { provider: string }) => row.provider),
		[second, local],
	);
	assert.equal((await call("roam.model.list", { workspace: session, query: second })).total, 2);
	assert.equal((await server.workers(ctx))[session], undefined);

	const agent = (await store.placesIn(session, ctx)).find((p) => p.kind === AgentKind.name);
	assert.ok(agent);
	const outcome = async (workspace: string) =>
		(await rpc("tools/call", { name: "roam.model.list", arguments: { workspace } })).result;
	const missing = await outcome("missing");
	assert.equal(missing.isError, true);
	assert.match(missing.content[0].text, /unavailable/);
	const grant = { workspace: session, thing: agent.thing, party: asPerson };
	await store.setRole({ ...grant, ...deny }, ctx);
	assert.deepEqual(await outcome(session), missing);
	await store.unsetRole(grant, ctx);
	await store.setArchived({ parent: workspace, workspace: session, archived: true }, ctx);
	assert.deepEqual(await outcome(session), missing);
});
