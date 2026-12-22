// Roam places and sessions as the caller. Only a send or a stop needs the session's worker.
import {
	compareNames,
	described,
	int,
	isChordError,
	matches,
	mayMake,
	NAME_MAX,
	obj,
	oneOf,
	opt,
	PI_WORKSPACE,
	Pi,
	type Reference,
	type RolePlaceRow,
	RolePlaces,
	type SessionId,
	sessionOf,
	str,
	until,
	Workspace,
	type WorkspaceId,
	wordsOf,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { callerKey, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { type Call, type Tool, ToolError, tool } from "./tools.ts";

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
	if (!opened) throw new ToolError("Session unavailable. Use roam_sessions to find a live session you can access.");
	return opened;
}

async function place(ctx: Context, workspace: WorkspaceId) {
	const ref = await permitted(ctx.get(Workspace, { workspace }));
	if (!ref?.info.value.present) throw new ToolError("Workspace unavailable. Check the ID and your access.");
	return ref;
}

const sessionField = described(str<SessionId>({ min: 1, max: 200 }), "Session ID from roam_sessions or roam_create.");
const workspaceField = described(
	str<WorkspaceId>({ min: 1, max: 200 }),
	"Workspace ID from roam_workspaces, including for Global.",
);
const nameField = str({ min: 1, max: NAME_MAX });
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
	if (!places) throw new ToolError("Workspace unavailable. Use roam_workspaces to find an accessible workspace.");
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

function title(name: string) {
	if (!name.trim()) throw new ToolError("Choose a non-blank session name.");
	return name.trim();
}

const target = {
	session: sessionField,
	conversation: opt(
		described(
			ConversationKey,
			"Optional guard from roam_inspect: refuse if this is no longer the main conversation.",
		),
	),
};

async function mainConversation(
	ctx: Context,
	session: SessionId,
	expected: ConversationKey | undefined,
	tick: "send" | "stop",
) {
	const { agent, main } = await requiredSession(ctx, session);
	if (expected !== undefined && expected !== main)
		throw new ToolError("The main conversation changed. Inspect the session before proceeding.");
	if (!agent.granted.has(tick)) throw new ToolError(`This session does not allow you to ${tick}.`);
	// The worker independently admits the caller and grants methods, including after a role change.
	const ref = await ctx.get(AgentConversation, { session, conversation: main });
	if (agent.main.value !== main)
		throw new ToolError("The main conversation changed while opening the worker. Inspect it again.");
	return { ref, conversation: main };
}

export const sessionTools: Tool[] = [
	tool({
		name: "roam_workspaces",
		readOnly: true,
		description:
			"Find accessible workspaces and projects, Global first, with their actual IDs and your roles. Use workspace with roam_sessions or roam_create.",
		input: obj(pageFields),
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
		name: "roam_sessions",
		readOnly: true,
		description:
			"Find live sessions across all accessible projects and Global, or under one workspace including descendants. Most recent first (epoch ms). attention is Roam activity, not your inbox.",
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
		name: "roam_inspect",
		readOnly: true,
		description:
			"Inspect a session's main conversation, chosen model and location, last reported run, permissions and subagents. Does not wake the worker. Use roam_read for messages.",
		input: obj({ session: sessionField }),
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
				},
				subagents: subagents.rows.map(({ conversation, name, run }) => ({ conversation, name, status: run.kind })),
			};
		},
	}),
	tool({
		name: "roam_create",
		destructive: false,
		idempotent: false,
		description:
			"Create an empty, named session with this workspace's native defaults for model, folder and sharing. Use the returned session ID with roam_send to start work. Each call creates a new session.",
		input: obj({ workspace: workspaceField, name: nameField }),
		async run({ workspace, name }, { ctx }) {
			const parent = await place(ctx, workspace);
			if (!parent.makeWorkspace || !parent.makes || !mayMake(parent.makes.value, SessionWorkspace)) {
				throw new ToolError(
					"Choose a workspace where you can create sessions (Editor or above), not a session ID.",
				);
			}
			const made = await parent.makeWorkspace({ kind: SessionWorkspace.name, name: title(name), input: {} }, ctx);
			return { session: sessionOf(made.workspace) };
		},
	}),
	tool({
		name: "roam_send",
		destructive: false,
		idempotent: true,
		description:
			"Send as yourself to the main conversation. Returns on acceptance, not completion. Retry identical arguments with the same request_id in the same conversation; use roam_read for replies.",
		input: obj({
			...target,
			text: str({ min: 1, max: 100_000 }),
			mode: opt(
				described(
					oneOf("queue", "steer", "chat"),
					"When busy, queue after the run (default) or steer at the next step. Chat posts to people without starting a turn; the agent can see it on a later turn.",
				),
			),
			request_id: described(
				str({ min: 1, max: 192 }),
				"Choose a new unique ID per message, e.g. a UUID. Keep it unchanged on retry.",
			),
		}),
		async run({ session, conversation: expected, text, mode = "queue", request_id }, { ctx }) {
			if (!text.trim() || !request_id.trim()) throw new ToolError("Both text and request_id must be non-blank.");
			const { ref, conversation } = await mainConversation(ctx, session, expected, "send");
			if (!ref.submit) throw new ToolError("You cannot send to this conversation.");
			// Native deduplication is per person and conversation. Namespace IDs separately from the browser composer.
			await ref.submit(
				{
					parts: [text],
					to: mode === "chat" ? "people" : "agent",
					whenBusy: mode === "steer" ? "steer" : "followUp",
					requestId: `roam-mcp:${request_id}`,
				},
				ctx,
			);
			return { session, conversation, request_id, mode, accepted: true };
		},
	}),
	tool({
		name: "roam_stop",
		destructive: true,
		idempotent: false,
		description:
			"Stop whatever is running in the main conversation when this lands. Like Roam's Stop, it returns people's queued messages to their composers. Do not retry blindly; it could stop a newer run.",
		input: obj(target),
		async run({ session, conversation: expected }, { ctx }) {
			const { ref, conversation } = await mainConversation(ctx, session, expected, "stop");
			if (!ref.abort) throw new ToolError("You cannot stop this conversation.");
			await ref.abort(ctx);
			return { session, conversation, stop_requested: true };
		},
	}),
	tool({
		name: "roam_rename",
		destructive: false,
		idempotent: true,
		description: "Rename an accessible session for everyone who sees it. Its ID and workspace stay the same.",
		input: obj({ session: sessionField, name: nameField }),
		async run({ session, name }, { ctx }) {
			const here = await place(ctx, session);
			if (here.info.value.kind !== SessionWorkspace.name || !here.setName)
				throw new ToolError("Choose a session you can rename.");
			const renamed = title(name);
			await here.setName({ name: renamed }, ctx);
			return { session, name: renamed };
		},
	}),
];
