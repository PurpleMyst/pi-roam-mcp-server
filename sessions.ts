// Roam places and sessions as the caller. Only send, stop and compact here need a worker.
import {
	compareNames,
	described,
	int,
	isChordError,
	matches,
	obj,
	oneOf,
	opt,
	PI_WORKSPACE,
	Pi,
	type Reference,
	type RolePlaceRow,
	RolePlaces,
	type SessionId,
	str,
	until,
	Workspace,
	type WorkspaceId,
	wordsOf,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { callerKey, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import {
	AgentConversation,
	AgentKind,
	LocationInputOrNull,
	ModelChoiceOrNull,
	SessionWorkspace,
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

// A hidden place and a missing one are indistinguishable. Don't turn a transient failure into loss of access.
async function permitted<T>(hold: Promise<T>): Promise<T | null> {
	try {
		return await hold;
	} catch (error) {
		if (isChordError(error) && error.code === "forbidden") return null;
		throw error;
	}
}

/** Resolve the real agent thing and current main key under this person's Read grant. Never a server hold. */
export async function openSession(ctx: Context, session: SessionId): Promise<Opened | null> {
	if (ctx.principal?.kind !== "person") throw new ToolError("A person is required to open a session.");
	const access = await ctx.get(SessionAccess, { session, callerKey: callerKey(ctx.principal) });
	const answer = access.answer.value;
	if (!answer?.ticks.includes("read")) return null;
	const agent = await permitted(ctx.get(AgentKind.contract, { workspace: session, thing: answer.agentThing }));
	if (!agent?.granted.has("read")) return null;
	// A new session can be opened before it has reported a single conversation.
	const main = await until(agent.main, (key) => key !== null, ctx);
	return main === null ? null : { agent, main };
}

/** Main's own choices take precedence, including an explicit null (no working folder). */
export async function sessionChoices(ctx: Context, { agent, main }: Opened) {
	const { rows } = await until(agent.settings, () => true, ctx);
	const own = rows.find((row) => row.conversation === main);
	return {
		model: own?.model === undefined ? agent.model.value : own.model,
		location: own?.location === undefined ? agent.location.value : own.location,
	};
}

async function requiredSession(ctx: Context, session: SessionId) {
	const opened = await openSession(ctx, session);
	if (!opened)
		throw new ToolError("Session unavailable. Use roam.session.list to find a live session you can access.");
	return opened;
}

async function place(ctx: Context, workspace: WorkspaceId) {
	const ref = await permitted(ctx.get(Workspace, { workspace }));
	if (!ref?.info.value.present) throw new ToolError("Workspace unavailable. Check the ID and your access.");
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
	const places = await permitted(
		ctx.get(RolePlaces, {
			under: workspace,
			kind: sessions ? SessionWorkspace.name : "",
			containers: !sessions,
			makes: "",
			activity: sessions,
		}),
	);
	if (!places) throw new ToolError("Workspace unavailable. Use roam.workspace.list to find an accessible workspace.");
	const words = wordsOf(query);
	const { rows } = await until(places.list, () => true, ctx);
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
function displayName(row: RolePlaceRow) {
	return row.kind === Pi.name ? "Global" : row.name;
}

const guarded = {
	session: sessionId,
	conversation: described(ConversationKey, "Main key from roam.session.inspect. Refuse a changed main."),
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
	const ref = await ctx.get(AgentConversation, { session, conversation: main });
	if (agent.main.value !== main)
		throw new ToolError("The main conversation changed while opening the worker. Inspect it again.");
	return { ref, conversation: main };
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
			"Inspect a session: main conversation key, model, location, last reported run, permissions and subagents. No wake.",
		input: obj({ session: sessionId }),
		async run({ session }, { ctx }) {
			const opened = await requiredSession(ctx, session);
			const { agent, main } = opened;
			const [here, choices, conversations, subagents] = await Promise.all([
				place(ctx, session),
				sessionChoices(ctx, opened),
				until(agent.conversations, () => true, ctx),
				until(agent.subagents, () => true, ctx),
			]);
			const info = here.info.value;
			if (!info.present) throw new ToolError("Session unavailable.");
			const seen = conversations.rows.find((row) => row.conversation === main);
			const run = seen?.run;
			return {
				session,
				name: info.name,
				workspace: info.parent,
				private: info.private,
				conversation: main,
				...choices,
				status: run?.kind ?? "idle",
				last_activity_at: seen?.lastActivityAt || null,
				...(run?.kind === "failed" || run?.kind === "stopped" ? { reason: run.reason } : {}),
				...(run?.kind === "busy" && run.work
					? { work: { started_at: run.work.startedAt, rounds: run.work.rounds, step: run.work.step } }
					: {}),
				can: {
					send: agent.granted.has("send"),
					stop: agent.granted.has("stop"),
					rename: here.granted.has("rename"),
					configure: agent.granted.has("configure"),
				},
				subagents: subagents.rows.map(({ conversation, name, run }) => ({ conversation, name, status: run.kind })),
			};
		},
	}),
	tool({
		name: "roam.session.configure",
		description:
			"Set model OR working location on the inspected main and its session default. Configure required. No turn. null clears. Inspect before sending.",
		input: obj({
			...guarded,
			model: opt(described(ModelChoiceOrNull, "Choose from roam.model.list for this session. Omit location.")),
			location: opt(
				described(LocationInputOrNull, "Machine and existing folder, not a workspace move. Omit model."),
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
		description:
			"Send a message as me to main. Can start work. Accepted ≠ done. Retry only identical arguments with the same conversation and request_id.",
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
		async run({ session, conversation: expected, text, mode = "queue", request_id }, { ctx }) {
			if (!text.trim()) throw new ToolError("Message text must be non-blank.");
			const { ref, conversation } = await mainConversation(ctx, session, expected, "send");
			if (!ref.submit) throw new ToolError("You cannot send to this conversation.");
			// Native deduplication is per person and conversation. Namespace IDs separately from the browser composer.
			await ref.submit(
				{
					parts: [text],
					to: mode === "chat" ? "people" : "agent",
					whenBusy: mode === "steer" ? "steer" : "followUp",
					requestId: nativeKey(request_id),
				},
				ctx,
			);
			return { session, conversation, request_id, mode, accepted: true };
		},
	}),
	tool({
		name: "roam.conversation.stop",
		destructive: true,
		description:
			"Stop main run on arrival; return queued messages to their composers. Never replay: could stop a newer run.",
		input: obj(target),
		async run({ session, conversation: expected }, { ctx }) {
			const { ref, conversation } = await mainConversation(ctx, session, expected, "stop");
			if (!ref.abort) throw new ToolError("You cannot stop this conversation.");
			await ref.abort(ctx);
			return { session, conversation, stop_requested: true };
		},
	}),
	tool({
		name: "roam.conversation.compact",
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
		description: "Rename a live project, session or other non-root workspace for everyone. Its ID stays the same.",
		input: obj({ workspace: described(workspaceId, "Live non-root workspace or session ID."), name: nameField }),
		async run({ workspace, name }, { ctx }) {
			const here = await place(ctx, workspace);
			if (here.info.value.parent === null || !here.setName)
				throw new ToolError("Choose a non-root workspace you can rename.");
			const renamed = name.trim();
			await here.setName({ name: renamed }, ctx);
			return { workspace, name: renamed };
		},
	}),
];
