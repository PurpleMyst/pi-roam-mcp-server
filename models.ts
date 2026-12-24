import {
	awaitWithContext,
	bool,
	checkValue,
	described,
	followMembers,
	type InterfaceRef,
	int,
	matches,
	NAME_MAX,
	obj,
	opt,
	type PiRoamPrincipal,
	type Reference,
	type Self,
	type Static,
	sessionOf,
	str,
	ThingKindsView,
	until,
	Workspace,
	type WorkspaceId,
	withAbortSignal,
	wordsOf,
} from "@earendil-works/pi-roam/v1";
import { MODEL_CHOICE_FIELDS, THINKING_LEVELS } from "@earendil-works/pi-roam/v1/harness";
import { ModelProvider, type ProviderId, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { type InterfaceHolder, thingAs } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { openSession } from "./sessions.ts";
import { type Call, checked, type Tool, ToolError, tool, workspaceId } from "./tools.ts";

const unavailable = "Model list unavailable. Check the workspace or session and your access.";
const listInput = obj({
	workspace: described(workspaceId, "Workspace ID for new sessions, or a live session ID for its own agents."),
	query: opt(described(str({ max: 200 }), "Match word prefixes in names and model IDs, or a full provider ID.")),
	reasoning: opt(described(bool(), "Filter by reasoning support. Omit for all models.")),
	offset: opt(described(int({ min: 0, max: Number.MAX_SAFE_INTEGER }), "Pass next_offset with the same filters.")),
	limit: opt(described(int({ min: 1, max: 100 }), "Maximum results (default 25).")),
});

// SessionModels lists providers, not models. Its merged list method is worker-only. Keep the lists
// followed until ctx releases the references so we can recheck membership after the parallel reads.
async function readProviders(
	ctx: Call["ctx"],
	workspace: WorkspaceId,
	offers: Reference<typeof SessionModels>,
	asProvider: InterfaceHolder<typeof ModelProvider>,
) {
	const deadline = withAbortSignal(AbortSignal.timeout(8_000), ctx);
	const refs = new Map<ProviderId, InterfaceRef<typeof ModelProvider>>();
	try {
		await until(offers.complete, (done) => done, deadline);
		followMembers(offers, ["listed"]);
		const { rows } = await until(offers.listed, () => true, deadline);
		// A denial, timeout or failed provider leaves no entry, never its name or diagnostic.
		await Promise.allSettled(
			rows.map(async ({ provider }) => {
				const ref = await awaitWithContext(asProvider({ workspace, thing: provider }, ctx), deadline);
				if (!ref.granted.has("read")) return;
				followMembers(ref, ["models"]);
				await until(ref.models, () => true, deadline);
				refs.set(provider, ref);
			}),
		);
		return refs;
	} catch {
		return undefined;
	}
}

function summaries(ref: InterfaceRef<typeof ModelProvider> | undefined) {
	if (ref?.state.value.kind !== "live" || !ref.granted.has("read")) return;
	try {
		if (ref.info.value.catalog.kind === "listed") return ref.models.value.rows;
	} catch {
		// A list can fail after its first value even while the reference is live.
		return undefined;
	}
}

// Labels can be arbitrary provider text. Never shorten an ID: only offer choices Roam can accept.
function label(text: string) {
	return text.length <= NAME_MAX ? text : `${text.slice(0, NAME_MAX - 1).toWellFormed()}…`;
}

async function listModels(
	ctx: Call["ctx"],
	asProvider: InterfaceHolder<typeof ModelProvider>,
	{ workspace, query = "", reasoning: wantsReasoning, offset = 0, limit = 25 }: Static<typeof listInput>,
) {
	if (ctx.principal?.kind !== "person") throw new ToolError(unavailable);
	const place = await ctx.get(Workspace, { workspace });
	const { present, kind } = place.info.value;
	if (!present) throw new ToolError(unavailable);
	const agents = kind === SessionWorkspace.name ? "own" : "new";
	const opened = agents === "own" ? await openSession(ctx, sessionOf(workspace)) : null;
	if (agents === "own" && !opened) throw new ToolError(unavailable);
	if (agents === "new") {
		const kinds = await ctx.get(ThingKindsView, {});
		if (kinds.workspaceKinds.value[kind]?.leaf !== false) throw new ToolError(unavailable);
	}
	const offers = await ctx.get(SessionModels, { workspace, agents });
	const refs = await readProviders(ctx, workspace, offers, asProvider);
	ctx.abortSignal?.throwIfAborted();
	if (place.state.value.kind !== "live" || !place.info.value.present || offers.state.value.kind !== "live")
		throw new ToolError(unavailable);
	if (opened) {
		const { agent, main } = opened;
		if (agent.state.value.kind !== "live" || !agent.granted.has("read") || agent.main.value !== main)
			throw new ToolError(unavailable);
	}

	const words = wordsOf(query);
	const models = [];
	let total = 0;
	let partial = !refs || !offers.complete.value;
	for (const { provider, name: account } of refs ? offers.listed.value.rows : []) {
		const rows = summaries(refs?.get(provider));
		if (!rows || !provider.trim() || checkValue(MODEL_CHOICE_FIELDS.provider, provider)) {
			partial = true;
			continue;
		}
		const provider_name = label(account);
		for (const { model, name, reasoning, contextWindow, cost } of rows) {
			if (!model.trim() || checkValue(MODEL_CHOICE_FIELDS.model, model)) {
				partial = true;
				continue;
			}
			if (wantsReasoning !== undefined && reasoning !== wantsReasoning) continue;
			const display = label(name);
			// Don't match a model version against stray digits in the provider UUID.
			if (words.length && query !== provider && !matches([provider_name, model, display].join(" "), words)) continue;
			total++;
			if (total <= offset || models.length === limit) continue;
			const { input, output, cacheRead, cacheWrite } = cost;
			models.push({
				provider,
				provider_name,
				model,
				name: display,
				reasoning,
				context_window: contextWindow,
				cost: { input, output, cacheRead, cacheWrite },
			});
		}
	}
	return {
		workspace,
		agents,
		conversation: opened?.main,
		partial,
		thinking_levels: THINKING_LEVELS,
		models,
		total,
		...(offset + limit < total ? { next_offset: offset + limit } : {}),
	};
}

export function modelTools(self: Self<PiRoamPrincipal>): Tool[] {
	const asProvider = thingAs(self, ModelProvider);
	return [
		tool({
			name: "roam.model.list",
			readOnly: true,
			openWorld: true,
			description:
				"List offered chat models and exact provider/model IDs. May be partial. Requested thinking can be clamped.",
			input: listInput,
			run: (args, { ctx }) => checked(listModels(ctx, asProvider, args), unavailable),
		}),
	];
}
