// One read surface for Roam's committed transcript and the plugin’s session notifications.
import {
	AssistantEntry,
	BACKGROUND_CONTEXT,
	checkValue,
	int,
	isChordError,
	obj,
	oneOf,
	opt,
	type SessionId,
	type Static,
	str,
	type WithTicks,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey, type InputAuthor, inputAuthor, saidParts } from "@earendil-works/pi-roam/v1/harness";
import { callerKey, type ServerRuntime, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, ChatEntry } from "@earendil-works/pi-roam/v1/sessions";
import type { ConversationView, EntryId, EntryRecord, LiveState } from "@earendil-works/pi-roam/v1/worker";
import { needsAttention } from "./decisions.ts";
import type { Observe, Pulse, Reason, Snapshot } from "./events-api.ts";
import { openSession } from "./sessions.ts";
import { type Call, type Persona, type Tool, ToolError, tool } from "./tools.ts";

type Ctx = Call["ctx"];
type State = "working" | "idle" | "failed" | "stopped";
type Stream = {
	session: SessionId;
	conversation: ConversationKey;
	feed: WithTicks<typeof AgentConversation, ["read"]>;
	view: ConversationView;
	head: EntryId | undefined;
	live: LiveState;
	state: State;
};

function stateOf({ run, runFailure }: LiveState): State {
	if (run) return "working";
	if (!runFailure) return "idle";
	return runFailure.reason === "aborted" ? "stopped" : "failed";
}

// Every hold, including the worker, belongs to this one caller scope.
async function withTranscript<T>(
	ctx: Ctx,
	session: SessionId,
	asked: ConversationKey | undefined,
	read: (stream: Stream) => Promise<T>,
): Promise<T | null> {
	const agent = await openSession(ctx, session);
	if (!agent) return null;
	const conversation = asked ?? agent.main;
	if (!Number.isSafeInteger(Number(conversation))) throw new ToolError("Invalid conversation.");
	const feed = withTicks(await ctx.get(AgentConversation, { session, conversation }), "read");
	if (!feed) return null;
	// AgentConversation sends Durable's view and entry records as unknown, with images as references.
	const view = feed.view.value as ConversationView | null;
	if (!view) throw new ToolError("Conversation unavailable. Check roam_inspect.");
	const live = (view.docs["pi.live"] ?? {}) as LiveState;
	const result = await read({
		session,
		conversation,
		feed,
		view,
		head: view.entries.at(-1)?.id,
		live,
		state: stateOf(live),
	});
	// Synchronous values outlive their grants. A disconnect is retryable, not proof of revocation.
	const status = feed.state.value;
	if (status.kind === "ended") throw status.error;
	if (status.kind !== "live") throw new ToolError("Transcript temporarily unavailable. Retry with the same cursor.");
	return feed.granted.has("read") ? result : null;
}

type Page = { items: readonly EntryRecord[]; more: boolean };
type Position = { direction: "before" | "after"; entry: number };

/** Read within the observed view's high-water mark, filling a gap from immutable history if necessary. */
async function page(ctx: Ctx, { feed, view, head }: Stream, limit: number, position?: Position): Promise<Page> {
	const empty = { items: [], more: false };
	if (head === undefined) return empty;
	if (position?.direction === "after") {
		const after = position.entry;
		if (after >= head) return empty;
		if ((view.before ?? 0) <= after) {
			const items = view.entries.filter((item) => item.id > after);
			return { items: items.slice(0, limit), more: items.length > limit };
		}
		// Bounds in entries() are inclusive; entry IDs need not be consecutive in a conversation.
		return (await feed.entries(
			{ minEntry: (after + 1) as EntryId, maxEntry: head, order: "ascending", limit },
			ctx,
		)) as Page;
	}
	if (!position && (view.before === undefined || view.entries.length >= limit)) {
		return { items: view.entries.slice(-limit), more: view.before !== undefined || view.entries.length > limit };
	}
	const maxEntry = position ? (Math.min(head, position.entry - 1) as EntryId) : head;
	if (maxEntry < 1) return empty;
	return (await feed.entries({ maxEntry, order: "descending", limit }, ctx)) as Page;
}

type Row = { entry: string; at: number; text: string } & (
	| { kind: "message"; sender: InputAuthor; to: "people" | "agent" }
	| { kind: "answer" }
);

/** Never serialize a native entry, a tool call, a thinking part, or a context/mention expansion. */
function rowOf(item: EntryRecord): Row | undefined {
	const entry = String(item.id);
	if (ChatEntry.is(item)) {
		const { author, said, sentAt } = item.data;
		return { entry, kind: "message", to: "people", sender: author, text: said, at: sentAt };
	}
	const message = item.model?.[0];
	const sender = inputAuthor(item);
	if (sender && message?.role === "user" && typeof message.content !== "string") {
		// Drop the harness's sender and chat blocks by position. Typed sender-like text stays verbatim.
		const text = saidParts(message.content, item)
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("");
		return { entry, kind: "message", to: "agent", sender, text, at: message.timestamp };
	}
	// The same final-answer criterion as SessionControl.answer, without the model's other fields.
	if (AssistantEntry.is(item) && message?.role === "assistant" && message.stopReason === "stop") {
		const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
		if (text.trim()) return { entry, kind: "answer", text, at: message.timestamp };
	}
}

const sessionId = str<SessionId>({ min: 1, max: 200 });
const ReadCursor = obj({
	session: sessionId,
	conversation: ConversationKey,
	entry: int({ min: 0, max: Number.MAX_SAFE_INTEGER }),
	direction: oneOf("after", "before"),
});

function positionOf(cursor: string, stream: Stream): Position {
	let decoded: Static<typeof ReadCursor>;
	try {
		decoded = JSON.parse(Buffer.from(cursor, "base64url").toString());
	} catch {
		throw new ToolError("Invalid transcript cursor.");
	}
	if (
		checkValue(ReadCursor, decoded) !== undefined ||
		decoded.session !== stream.session ||
		decoded.conversation !== stream.conversation ||
		decoded.entry > (stream.head ?? 0)
	) {
		throw new ToolError("Cursor does not match this session and conversation. Read again without a cursor.");
	}
	return decoded;
}

/** Limit aggregate text, allowing a single large answer rather than cutting or skipping it. */
function visible({ items, more }: Page, direction: Position["direction"]) {
	const forward = direction === "after";
	const entries: Row[] = [];
	let size = 0;
	let boundary = 0;
	for (const item of forward ? items : items.toReversed()) {
		const row = rowOf(item);
		if (row) {
			const bytes = Buffer.byteLength(row.text);
			if (entries.length && size + bytes > 60_000) {
				more = true;
				break;
			}
			entries.push(row);
			size += bytes;
		}
		boundary = item.id;
	}
	return { entries: forward ? entries : entries.reverse(), boundary, more };
}

export const streamTools: Tool[] = [
	tool({
		name: "roam_read",
		readOnly: true,
		description:
			"Read committed messages with native senders and final answers, oldest first. Default: newest page of main; optionally give a conversation key from roam_inspect. Keep cursor for newer changes (repeat while more), or pass older as cursor for earlier history. Use the same session and conversation. Limit counts native entries including omitted activity, so pages can be empty.",
		input: obj({
			session: sessionId,
			conversation: opt(ConversationKey),
			cursor: opt(str({ min: 1, max: 2048, pattern: "^[A-Za-z0-9_-]+$" })),
			limit: opt(int({ min: 1, max: 100 })),
		}),
		async run({ session, conversation: asked, cursor, limit = 30 }, { ctx }) {
			const result = await withTranscript(ctx, session, asked, async (stream) => {
				const { conversation, state, live } = stream;
				const position = cursor ? positionOf(cursor, stream) : undefined;
				const forward = position?.direction === "after";
				const raw = await page(ctx, stream, limit, position);
				const { entries, more, boundary } = visible(raw, position?.direction ?? "before");
				const mark = (direction: Position["direction"], entry: number) =>
					Buffer.from(JSON.stringify({ session, conversation, direction, entry })).toString("base64url");
				const end = forward ? boundary || position.entry : (raw.items.at(-1)?.id ?? 0);
				return {
					session,
					conversation,
					state,
					...(state === "failed" ? { failure: live.runFailure?.reason } : {}),
					entries,
					cursor: mark("after", end),
					more: forward && more,
					...(!forward && more && boundary ? { older: mark("before", boundary) } : {}),
				};
			});
			if (!result) throw new ToolError("Session unavailable or transcript access denied.");
			return result;
		},
	}),
];

/** A background read gets the subscriber's own native admission, including on the worker. */
async function asPerson<T>(
	runtime: ServerRuntime,
	who: Persona,
	session: string,
	read: (ctx: Ctx, id: SessionId) => Promise<T>,
): Promise<T | null> {
	if (checkValue(sessionId, session) !== undefined) return null;
	const principal = { kind: "person", person: who.person, name: who.name } as const;
	const context = withAbortSignal(AbortSignal.timeout(20_000), BACKGROUND_CONTEXT);
	try {
		// The Events API takes plain strings. SessionAccess checks that this names an actual session.
		return await runtime.host.root((ctx) => read(ctx, session as SessionId), context, { principal });
	} catch (error) {
		if (isChordError(error) && error.code === "forbidden") return null;
		throw error;
	}
}

/** Server-side ACL only: an access probe must not start a worker. */
export async function canRead(runtime: ServerRuntime, who: Persona, session: string): Promise<boolean> {
	const granted = await asPerson(runtime, who, session, async (ctx, id) => {
		if (ctx.principal?.kind !== "person") return false;
		const access = await ctx.get(SessionAccess, { session: id, callerKey: callerKey(ctx.principal) });
		if (access.state.value.kind !== "live") throw new Error("Session access temporarily unavailable");
		return access.answer.value?.ticks.includes("read") === true;
	});
	return granted === true;
}

// Private, persisted by the event queue. A scan examines at most 20 native entries; even
// three pulses per entry plus one final status fit in a 64-pulse delivery window.
type Checkpoint = { conversation: ConversationKey; entry: number; state: State; retry?: EntryId };
const SCAN = 20;

async function changes(ctx: Ctx, stream: Stream, cursor?: string): Promise<Snapshot> {
	const { session, conversation, head, live } = stream;
	const updates: Pulse[] = [];
	const mark = (entry: number, state: State, retry?: EntryId) =>
		JSON.stringify({ conversation, entry, state, retry } satisfies Checkpoint);
	if (!cursor) return { cursor: mark(head ?? 0, stream.state), updates };
	const previous: Checkpoint = JSON.parse(cursor);
	// Entry IDs are session-wide. A change of main needn't replay the new main's whole ancestry.
	let through = previous.entry;
	let state = previous.conversation === conversation ? previous.state : "idle";
	const { items, more } = await page(ctx, stream, SCAN, { direction: "after", entry: through });
	const emit = (reason: Reason, at = Date.now(), actor?: string) => {
		const id = JSON.stringify([session, conversation, through, reason]);
		updates.push({
			id,
			reason,
			at,
			conversation,
			...(through && through <= (head ?? 0) ? { entry: String(through) } : {}),
			...(actor ? { actor } : {}),
		});
	};
	const transition = (next: State, at?: number) => {
		if (next !== state) emit(next, at);
		state = next;
	};
	for (const item of items) {
		if (item.kind === "pi.things.request") {
			const attention = await needsAttention(ctx, { session, conversation, entry: String(item.id) }, item.data);
			// The transcript can arrive before Things acknowledges this card. Retry just this entry
			// on the next poll, keeping all preceding pulses and the checkpoint together.
			if (attention === undefined && previous.retry !== item.id) {
				return { updates, more: true, cursor: mark(through, state, item.id) };
			}
			through = item.id;
			if (attention) emit("attention");
			continue;
		}
		through = item.id;
		const row = rowOf(item);
		if (row?.kind === "message") {
			if (row.sender.kind === "person") emit("message", row.at, row.sender.person);
			if (row.to === "agent") transition("working", row.at);
			continue;
		}
		const message = item.model?.[0];
		if (AssistantEntry.is(item) && message?.role === "assistant") {
			// Some runs (e.g. request settlements) have no authored input visible to this reader.
			transition("working", message.timestamp);
			if (row?.kind === "answer") emit("answer", row.at);
			if (message.stopReason === "aborted") transition("stopped", message.timestamp);
			else if (message.stopReason === "error") transition("failed", message.timestamp);
			// A final answer can be committed while after-run work continues. Do not report idle early.
			else if (message.stopReason === "stop" && (!live.run || item.id < (live.run.first ?? 0)))
				transition("idle", message.timestamp);
		}
	}
	// Do not jump ahead of a backlog. At its end, include state-only changes (e.g. a missing model).
	if (!more) transition(stream.state);
	return { updates, more, cursor: mark(through, state) };
}

export function observer(runtime: ServerRuntime): Observe {
	return (who, session, cursor) =>
		asPerson(runtime, who, session, (ctx, id) =>
			withTranscript(ctx, id, undefined, (stream) => changes(ctx, stream, cursor)),
		);
}
