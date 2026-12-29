// Roam places and sessions as the caller.
import {
	bool,
	compareNames,
	described,
	int,
	isChordError,
	matches,
	method,
	obj,
	oneOf,
	opt,
	PI_WORKSPACE,
	Pi,
	PluginError,
	plugin,
	type Reference,
	type RolePlaceRow,
	RolePlaces,
	Session,
	SessionId,
	str,
	until,
	Workspace,
	type WorkspaceId,
	whileFollowed,
	withAbortSignal,
	wordsOf,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { callerKey, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import {
	AgentConversation,
	AgentKind,
	LocationInputOrNull,
	ModelChoiceOrNull,
	type RunState,
	SessionWorkspace,
	type SubagentRow,
} from "@earendil-works/pi-roam/v1/sessions";
import {
	type Call,
	checked,
	nameField,
	nativeKey,
	requestKey,
	sessionId,
	type Tool,
	ToolError,
	tool,
	workspaceId,
} from "./tools.ts";

type Context = Call["ctx"];
type Opened = { agent: Reference<typeof AgentKind.contract>; main: ConversationKey };
const NO_SESSION = "Session unavailable. Use roam.session.list to find a live session you can access.";

// A hidden session and a missing one are indistinguishable. Only a definitive denial
// should look like loss of access to the events observer, never a transient failure.
function permitted<T>(hold: Promise<T>): Promise<T | null> {
	return checked(
		hold.catch((error) => {
			if (isChordError(error, "forbidden")) return null;
			throw error;
		}),
		NO_SESSION,
	);
}

/** Resolve the real agent thing and current main key under this person's Read grant. Never a server hold. */
export async function openSession(ctx: Context, session: SessionId): Promise<Opened | null> {
	if (ctx.principal?.kind !== "person") throw new ToolError("A person is required to open a session.");
	const access = await permitted(ctx.get(SessionAccess, { session, callerKey: callerKey(ctx.principal) }));
	const answer = access?.answer.value;
	if (!answer?.ticks.includes("read")) return null;
	const agent = await permitted(ctx.get(AgentKind.contract, { workspace: session, thing: answer.agentThing }));
	if (!agent?.granted.has("read")) return null;
	// A new session can be opened before it has reported a single conversation.
	const main = await permitted(until(agent.main, (key) => key !== null, ctx));
	return main === null || !agent.granted.has("read") ? null : { agent, main };
}

/** Main's own choices take precedence, including an explicit null (no working folder). */
export async function sessionChoices(ctx: Context, { agent, main }: Opened) {
	const { rows } = await checked(
		until(agent.settings, () => true, ctx),
		NO_SESSION,
	);
	const own = rows.find((row) => row.conversation === main);
	return {
		model: own?.model === undefined ? agent.model.value : own.model,
		location: own?.location === undefined ? agent.location.value : own.location,
	};
}

async function requiredSession(ctx: Context, session: SessionId) {
	const opened = await openSession(ctx, session);
	if (!opened) throw new ToolError(NO_SESSION);
	return opened;
}

async function place(ctx: Context, workspace: WorkspaceId) {
	const denied = "Workspace unavailable. Check the ID and your access.";
	const ref = await checked(ctx.get(Workspace, { workspace }), denied);
	if (!ref.info.value.present) throw new ToolError(denied);
	return ref;
}

const workspaceField = described(workspaceId, "Workspace ID from roam.workspace.list, including for Global.");
const pageFields = {
	query: opt(described(str({ max: 200 }), "Match words in the title by prefix, ignoring case and accents.")),
	offset: opt(
		described(int({ min: 0, max: Number.MAX_SAFE_INTEGER }), "Pass next_offset to continue the same listing."),
	),
	limit: opt(described(int({ min: 1, max: 100 }), "Maximum results (default 25).")),
};

// RolePlaces is Roam's whole, ACL-filtered view. Filter and order a fresh array, never the shared rows.
async function listing(
	ctx: Context,
	kind: "workspaces" | "sessions",
	{
		workspace = PI_WORKSPACE,
		query = "",
		offset = 0,
		limit = 25,
	}: {
		workspace?: WorkspaceId;
		query?: string;
		offset?: number;
		limit?: number;
	},
) {
	const sessions = kind === "sessions";
	const denied = "Workspace unavailable. Use roam.workspace.list to find an accessible workspace.";
	const places = await checked(
		ctx.get(RolePlaces, {
			under: workspace,
			kind: sessions ? SessionWorkspace.name : "",
			containers: !sessions,
			makes: "",
			activity: sessions,
		}),
		denied,
	);
	const words = wordsOf(query);
	const { rows } = await checked(
		until(places.list, () => true, ctx),
		denied,
	);
	const found = rows.filter((row) => matches(displayName(row), words));
	found.sort(
		sessions
			? (a, b) => b.activity!.touchedAt - a.activity!.touchedAt || compareNames(a, b)
			: (a, b) => Number(b.kind === Pi.name) - Number(a.kind === Pi.name) || compareNames(a, b),
	);
	const end = offset + limit;
	return { items: found.slice(offset, end), total: found.length, ...(end < found.length ? { next_offset: end } : {}) };
}

// The root's stored name is not the one people see in Roam.
export function displayName(row: Pick<RolePlaceRow, "kind" | "name">) {
	return row.kind === Pi.name ? "Global" : row.name;
}

const guarded = {
	session: sessionId,
	conversation: described(
		ConversationKey,
		"Main key from roam.session.inspect or roam.session.create. Refuse a changed main.",
	),
};
const target = { session: sessionId, conversation: opt(guarded.conversation) };

function checkMain(main: ConversationKey, expected: ConversationKey | undefined) {
	if (expected !== undefined && expected !== main)
		throw new ToolError("The main conversation changed. Inspect the session before proceeding.");
}

async function mainConversation(
	ctx: Context,
	session: SessionId,
	expected: ConversationKey | undefined,
	tick: "send" | "stop" | "configure",
) {
	const { agent, main } = await requiredSession(ctx, session);
	checkMain(main, expected);
	if (!agent.granted.has(tick)) throw new ToolError(`This session does not allow you to ${tick}.`);
	// The worker independently admits the caller and grants methods, including after a role change.
	const ref = await checked(
		ctx.get(AgentConversation, { session, conversation: main }),
		"Conversation unavailable. Check access and inspect the session again.",
	);
	if (agent.main.value !== main)
		throw new ToolError("The main conversation changed while opening the worker. Inspect it again.");
	return { ref, conversation: main };
}

/** Native run diagnostics may quote the transcript. Read only; omit subsequent lines and obvious credentials. */
export function diagnostic(text: string) {
	const line = text.slice(0, 500).split(/[\r\n]/, 1)[0];
	if (
		/\b(?:bearer\s|roam_mcp_|whsec_|sk-[\w-]{12})/i.test(line) ||
		/(?:authorization|api[-_ ]?key|token|password|secret)["']?\s*[:=]/i.test(line)
	)
		return "[redacted]";
	return line === text ? line : `${line.slice(0, 499).toWellFormed()}…`;
}

function runFields(run?: RunState) {
	if (run?.kind === "busy") {
		const work = run.work;
		return {
			status: "working",
			...(work && { work: { started_at: work.startedAt, rounds: work.rounds, step: work.step } }),
		};
	}
	return {
		status: run?.kind ?? "idle",
		...(run?.kind === "failed" || run?.kind === "stopped" ? { reason: run.reason } : {}),
		...(run?.kind === "failed" && run.detail ? { detail: diagnostic(run.detail) } : {}),
	};
}

function subagent({ conversation, name, forked, model, location, run, lastActivityAt }: SubagentRow) {
	return { conversation, name, forked, model, location, ...runFields(run), last_activity_at: lastActivityAt || null };
}

// Optional plugins: match their PersistentMode v1 without installing either provider on a stock Pi.
function persistentMode(owner: "howaboua.pcc" | "howaboua.openai-responses") {
	const provider = plugin(owner);
	return {
		name: provider.name,
		contract: provider.remote("persistent", {
			version: 1,
			params: { session: SessionId, conversation: ConversationKey },
			hostAddress: ({ session }) => Session({ session }),
			admission: obj({}),
			state: { status: whileFollowed(oneOf("hidden", "off", "on", "paused")) },
			methods: { select: method(obj({ enabled: bool() }), bool()) },
			ticks: { read: { gives: ["status"] }, send: { gives: ["read", "select"] } },
		}),
	};
}
const modes = [persistentMode("howaboua.pcc"), persistentMode("howaboua.openai-responses")];

async function persistent(
	{ ctx, runtime }: Call,
	session: SessionId,
	conversation: ConversationKey,
	enabled?: boolean,
) {
	const { agent, main } = await requiredSession(ctx, session);
	checkMain(main, conversation);
	if (enabled !== undefined && !agent.granted.has("send")) throw new ToolError("Send required.");
	for (const { name, contract } of modes) {
		if (!runtime.plugins.rows().byName(name) || runtime.excluded().includes(name)) continue;
		const ref = await checked(
			ctx.get(contract, { session, conversation }, { readyTimeout: 8000 }),
			"Persistent unavailable.",
		).catch((error) => {
			if (isChordError(error, "unavailable")) return null;
			throw error;
		});
		if (!ref) continue;
		if (!ref.status) throw new ToolError(NO_SESSION);
		// On cold worker start the native offer begins hidden until model scope resolves.
		const deadline = AbortSignal.timeout(1500);
		const status = await checked(
			until(ref.status, (s) => s === "on" || s === "off", withAbortSignal(deadline, ctx)),
			"Persistent unavailable.",
		).catch((error) => {
			if (deadline.aborted) return null;
			throw error;
		});
		if (agent.main.value !== main || !agent.granted.has("read")) throw new ToolError(NO_SESSION);
		if (status !== "on" && status !== "off") continue;
		if (enabled === undefined) return { session, conversation, enabled: status === "on" };
		if (!ref.select) throw new ToolError("Send required.");
		const refusal = "Persistent refused. Check Send access, main and model; wait for idle.";
		if (!(await checked(ref.select({ enabled }, ctx), refusal))) throw new ToolError(refusal);
		return { session, conversation, enabled };
	}
	throw new ToolError("Persistent unavailable for this main and model.");
}

export const sessionTools: Tool[] = [
	tool({
		name: "roam.workspace.list",
		readOnly: true,
		description:
			"List live workspaces and projects, IDs and roles. Global first. Archived places → roam.workspace.archived.",
		input: obj({ workspace: opt(workspaceField), ...pageFields }),
		async run(args, { ctx }) {
			const { items, ...page } = await listing(ctx, "workspaces", args);
			return {
				...page,
				workspaces: items.map((row) => ({
					workspace: row.workspace,
					name: displayName(row),
					kind: row.kind,
					role: row.role,
					parent: row.path.at(-2)?.workspace ?? null,
					path: row.path.map(({ name }, i) => (i === 0 ? "Global" : name)),
				})),
			};
		},
	}),
	tool({
		name: "roam.session.list",
		readOnly: true,
		description:
			"List live sessions under a workspace (default Global), recent first. attention is activity, not your inbox.",
		input: obj({ workspace: opt(workspaceField), ...pageFields }),
		async run(args, { ctx }) {
			const { items, ...page } = await listing(ctx, "sessions", args);
			return {
				...page,
				sessions: items.map(({ workspace, name, path, role, activity }) => ({
					session: workspace,
					name,
					workspace: path.at(-2)?.workspace,
					workspace_name: path.length === 2 ? "Global" : path.at(-2)?.name,
					role,
					attention: activity!.attention,
					created_at: activity!.madeAt,
					last_activity_at: activity!.touchedAt,
				})),
			};
		},
	}),
	tool({
		name: "roam.session.inspect",
		readOnly: true,
		description:
			"Inspect main key, model, location, last reported run and failure detail, permissions and active/archived subagents. No wake.",
		input: obj({ session: sessionId }),
		async run({ session }, { ctx }) {
			const opened = await requiredSession(ctx, session);
			const { agent, main } = opened;
			const [here, choices, conversations, subagents, archived] = await checked(
				Promise.all([
					place(ctx, session),
					sessionChoices(ctx, opened),
					until(agent.conversations, () => true, ctx),
					until(agent.subagents, () => true, ctx),
					until(agent.archivedSubagents, () => true, ctx),
				]),
				NO_SESSION,
			);
			const info = here.info.value;
			if (!info.present || agent.state.value.kind !== "live" || !agent.granted.has("read"))
				throw new ToolError(NO_SESSION);
			if (agent.main.value !== main)
				throw new ToolError("The main conversation changed. Inspect the session again.");
			const seen = conversations.rows.find((row) => row.conversation === main);
			return {
				session,
				name: info.name,
				workspace: info.parent,
				private: info.private,
				conversation: main,
				...choices,
				...runFields(seen?.run),
				last_activity_at: seen?.lastActivityAt || null,
				can: {
					send: agent.granted.has("send"),
					stop: agent.granted.has("stop"),
					rename: here.granted.has("rename"),
					configure: agent.granted.has("configure"),
				},
				subagents: subagents.rows.map(subagent),
				archived_subagents: archived.rows.map(subagent),
			};
		},
	}),
	tool({
		name: "roam.session.configure",
		openWorld: true,
		description:
			"Set model OR working location on the inspected main and its session default. Configure required. No turn. null clears. Inspect before sending.",
		input: obj({
			...guarded,
			model: opt(
				described(
					ModelChoiceOrNull,
					"{provider, model, thinking} from roam.model.list for this session. All three required. null selects no model. Omit location.",
				),
			),
			location: opt(
				described(
					LocationInputOrNull,
					"Flat {machine, folder} for an existing folder. null clears the location; unlike create it does not request scratch. Omit model.",
				),
			),
		}),
		async run({ session, conversation, model, location }, { ctx }) {
			// Two independent native writes would leave a partial edit if the second were refused.
			const { agent, main } = await requiredSession(ctx, session);
			checkMain(main, conversation);
			if (location !== undefined && model === undefined) {
				if (!agent.moveLocation) throw new ToolError("Configure required to change location.");
				const placed = await checked(
					agent.moveLocation({ conversation, location }, ctx),
					"Location refused. Check the folder, machine Use and the session’s Work permission.",
				);
				return { session, conversation, location: placed };
			}
			if (model === undefined || location !== undefined)
				throw new ToolError("Change exactly one of model or location per call.");
			if (!agent.setModel) throw new ToolError("Configure required to change model.");
			await checked(
				agent.setModel({ conversation, model }, ctx),
				"Model refused. Check roam.model.list in this session and your Configure permission.",
			);
			return { session, conversation, model };
		},
	}),
	tool({
		name: "roam.conversation.send",
		openWorld: true,
		description:
			"Send as me to main. Can start work. Acceptance is for the request_id, not proof of delivery. Retry only identical arguments with the same explicit conversation and key.",
		input: obj({
			...target,
			text: str({ min: 1, max: 100_000 }),
			mode: opt(
				described(
					oneOf("queue", "steer", "chat"),
					"queue (default), steer next step, or chat to people. Chat adds no prompt but may resume work; the agent can see it later.",
				),
			),
			request_id: requestKey,
		}),
		async run({ session, conversation: expected, text, mode = "queue", request_id }, { ctx, who }) {
			if (!text.trim()) throw new ToolError("Message text must be non-blank.");
			const { ref, conversation } = await mainConversation(ctx, session, expected, "send");
			if (!ref.submit) throw new ToolError("You cannot send to this conversation.");
			// One native namespace across modes: a mistaken retry must never post twice.
			const requestId = nativeKey(request_id);
			try {
				await checked(
					ref.submit(
						{
							parts: [text],
							to: mode === "chat" ? "people" : "agent",
							whenBusy: mode === "steer" ? "steer" : "followUp",
							requestId,
						},
						ctx,
					),
					"Send refused. Check the main conversation, Send permission and request_id.",
				);
			} catch (error) {
				// Durable throws an untyped error for chat -> input. Chord transports it as
				// PluginError("internal"). Never expose it or infer a refusal from other failures.
				if (
					error instanceof PluginError &&
					error.code === "internal" &&
					error.message ===
						`Request sessions:${who.person}:${requestId} already identifies a submission of type write`
				)
					throw new ToolError(
						"This request_id already identifies a chat. Check the transcript; retry only identical arguments.",
					);
				throw error;
			}
			// Roam 1.11 chat silently accepts an existing input key. No mode or text receipt.
			return {
				session,
				conversation,
				request_id,
				mode,
				accepted: true,
				accepted_for: "request_id",
				delivery: "new_or_duplicate",
				note: "Key accepted, not proof this text or mode was posted. Check transcript on reuse; never retry with a new key.",
			};
		},
	}),
	tool({
		name: "roam.conversation.stop",
		openWorld: true,
		destructive: true,
		description:
			"Stop main run on arrival; return queued messages to their composers. Never replay: could stop a newer run.",
		input: obj(target),
		async run({ session, conversation: expected }, { ctx }) {
			const { ref, conversation } = await mainConversation(ctx, session, expected, "stop");
			if (!ref.abort) throw new ToolError("You cannot stop this conversation.");
			await checked(ref.abort(ctx), "Stop refused. Check the main conversation and Stop permission.");
			return { session, conversation, stop_requested: true };
		},
	}),
	tool({
		name: "roam.conversation.persistent_get",
		destructive: false,
		openWorld: true,
		description:
			"Read optional Persistent mode on the inspected main. Requires Read. Can wake a worker and resume existing work.",
		input: obj(guarded),
		run: ({ session, conversation }, call) => persistent(call, session, conversation),
	}),
	tool({
		name: "roam.conversation.persistent_set",
		openWorld: true,
		description:
			"Set optional Persistent mode on the inspected idle main. Requires Send and a supported model. No new turn.",
		input: obj({ ...guarded, enabled: bool() }),
		run: ({ session, conversation, enabled }, call) => persistent(call, session, conversation, enabled),
	}),
	tool({
		name: "roam.conversation.compact",
		openWorld: true,
		description:
			"Summarize main context, not reset. Configure required. Can spend tokens. Waits for the task; timeout ≠ canceled. Never auto-retry.",
		input: obj({ ...guarded, instructions: opt(str({ min: 1, max: 4000, pattern: "\\S" })) }),
		async run({ session, conversation, instructions }, { ctx }) {
			const { ref } = await mainConversation(ctx, session, conversation, "configure");
			if (!ref.compact) throw new ToolError("Configure required to compact this conversation.");
			await checked(
				ref.compact(instructions === undefined ? {} : { instructions }, ctx),
				"Cannot compact. Check access, model, existing compaction or whether there is context to summarize.",
			);
			// Stop may have aborted the task or a busy run may not have applied the summary yet.
			return { session, conversation, task_finished: true };
		},
	}),
	tool({
		name: "roam.workspace.rename",
		destructive: false,
		description: "Rename a live project, session or other non-root workspace for everyone. Its ID stays the same.",
		input: obj({ workspace: described(workspaceId, "Live non-root workspace or session ID."), name: nameField }),
		async run({ workspace, name }, { ctx }) {
			const here = await place(ctx, workspace);
			if (here.info.value.parent === null || !here.setName)
				throw new ToolError("Choose a non-root workspace you can rename.");
			const renamed = name.trim();
			await checked(
				here.setName({ name: renamed }, ctx),
				"Rename refused. Check the name, workspace and Rename permission.",
			);
			return { workspace, name: renamed };
		},
	}),
];
