// One read surface for Roam's committed transcript and the plugin’s session notifications.
import {
	AssistantEntry,
	BACKGROUND_CONTEXT,
	checkValue,
	described,
	int,
	isChordError,
	obj,
	oneOf,
	opt,
	QUERY_MAX,
	type SessionId,
	type Static,
	str,
	type WithTicks,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey, type InputAuthor, inputAuthor, saidParts } from "@earendil-works/pi-roam/v1/harness";
import { SessionSearch } from "@earendil-works/pi-roam/v1/search";
import { callerKey, type ServerRuntime, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, ChatEntry } from "@earendil-works/pi-roam/v1/sessions";
import type { ConversationView, EntryId, EntryRecord, LiveState } from "@earendil-works/pi-roam/v1/worker";
import { needsAttention } from "./decisions.ts";
import type { Observe, Pulse, Reason, Snapshot } from "./events-api.ts";
import { openSession } from "./sessions.ts";
import { type Call, checked, type Persona, sessionId, type Tool, ToolError, tool } from "./tools.ts";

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
	{ session, conversation: asked, cursor }: Static<typeof Read>,
	read: (stream: Stream, position?: Position) => Promise<T>,
): Promise<T | null> {
	const agent = await openSession(ctx, session);
	if (!agent) return null;
	const conversation = asked ?? agent.main;
	if (!Number.isSafeInteger(Number(conversation))) throw new ToolError("Invalid conversation.");
	// Check the resolved target before a hold can wake a worker, especially if main has changed.
	const position = cursor ? positionOf(cursor, session, conversation) : undefined;
	const feed = withTicks(await ctx.get(AgentConversation, { session, conversation }), "read");
	if (!feed) return null;
	// AgentConversation sends Durable's view and entry records as unknown, with images as references.
	const view = feed.view.value as ConversationView | null;
	if (!view) throw new ToolError("Conversation unavailable. Check roam.session.inspect.");
	const head = view.entries.at(-1)?.id;
	if (position && position.entry > (head ?? 0))
		throw new ToolError("Cursor past the transcript. Read again without a cursor.");
	const live = (view.docs["pi.live"] ?? {}) as LiveState;
	const result = await read({ session, conversation, feed, view, head, live, state: stateOf(live) }, position);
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

/** A descending page of one tells us whether older rows exist. A gap must never return the preceding row. */
async function atEntry(ctx: Ctx, { feed, head }: Stream, entry: EntryId): Promise<Page> {
	if (head !== undefined && entry <= head) {
		const result = (await feed.entries({ maxEntry: entry, order: "descending", limit: 1 }, ctx)) as Page;
		if (result.items[0]?.id === entry) return result;
	}
	return { items: [], more: false };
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

const Read = obj({
	session: sessionId,
	conversation: opt(ConversationKey),
	entry: opt(
		described(str({ pattern: "^[1-9][0-9]{0,15}$" }), "Jump to one entry. Requires conversation; omit cursor."),
	),
	cursor: opt(
		described(
			str({ min: 1, max: 2048, pattern: "^[A-Za-z0-9_-]+$" }),
			"Pass cursor for newer entries or older for earlier history.",
		),
	),
	limit: opt(described(int({ min: 1, max: 100 }), "Native entries per page, including hidden activity (default 30).")),
});
const ReadCursor = obj({
	session: sessionId,
	conversation: ConversationKey,
	entry: int({ min: 0, max: Number.MAX_SAFE_INTEGER }),
	direction: oneOf("after", "before"),
});

function encodeCursor(value: Static<typeof ReadCursor>) {
	return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function positionOf(cursor: string, session: SessionId, conversation: ConversationKey): Position {
	let decoded: Static<typeof ReadCursor>;
	try {
		decoded = JSON.parse(Buffer.from(cursor, "base64url").toString());
	} catch {
		throw new ToolError("Invalid transcript cursor.");
	}
	if (
		checkValue(ReadCursor, decoded) !== undefined ||
		decoded.session !== session ||
		decoded.conversation !== conversation ||
		(decoded.direction === "before" && decoded.entry === 0) ||
		encodeCursor(decoded) !== cursor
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
		name: "roam.conversation.search",
		readOnly: true,
		description:
			"Search indexed messages in readable sessions without waking workers. Pass a hit to roam.conversation.read. The index can lag or match hidden entries.",
		input: obj({ query: str({ min: 1, max: QUERY_MAX }), limit: opt(int({ min: 1, max: 100 })) }),
		async run({ query, limit = 25 }, { ctx }) {
			if (!query.trim() || query.includes("\0")) throw new ToolError("Enter a non-blank search query without NUL.");
			if (ctx.principal?.kind !== "person") throw new ToolError("A person is required to search sessions.");
			// SessionSearch checks live Read before ranking and again on the final hits. Its snippets can
			// contain intermediate assistant text. Return only coordinates the transcript can reopen.
			const unavailable = "Session search unavailable.";
			const index = await checked(ctx.get(SessionSearch, {}), unavailable);
			const matches = await checked(index.search({ query, limit }, ctx), unavailable);
			const hits = matches
				.slice(0, limit)
				.filter(
					({ session, conversation, entry }) =>
						checkValue(sessionId, session) === undefined &&
						Number.isSafeInteger(Number(conversation)) &&
						Number.isSafeInteger(entry),
				)
				.map(({ session, conversation, entry }) => ({ session, conversation, entry: String(entry) }));
			return { hits };
		},
	}),
	tool({
		name: "roam.conversation.read",
		readOnly: false,
		destructive: true,
		description:
			"Read transcript messages and final answers. Can wake a worker and resume work. Default: newest on main. Keep session and conversation; follow more even on empty pages.",
		input: Read,
		async run(args, { ctx }) {
			const target = args.entry ? Number(args.entry) : undefined;
			if (target !== undefined) {
				if (!args.conversation || args.cursor)
					throw new ToolError("For an entry, give conversation and omit cursor.");
				if (!Number.isSafeInteger(target)) throw new ToolError("Invalid entry ID.");
			}
			const read = withTranscript(ctx, args, async (stream, position) => {
				const { session, conversation, state, live, head } = stream;
				const about = {
					session,
					conversation,
					state,
					...(state === "failed" ? { failure: live.runFailure?.reason } : {}),
				};
				const forward = position?.direction === "after";
				const raw = target
					? await atEntry(ctx, stream, target as EntryId)
					: await page(ctx, stream, args.limit ?? 30, position);
				const { entries, more, boundary } = visible(raw, position?.direction ?? "before");
				if (target && !entries.length) return { ...about, entries, not_displayed: true };
				const mark = (direction: Position["direction"], entry: number) =>
					encodeCursor({ session, conversation, direction, entry });
				const end = forward ? boundary || position.entry : (raw.items.at(-1)?.id ?? 0);
				return {
					...about,
					entries,
					cursor: mark("after", end),
					more: target ? end < (head ?? 0) : forward && more,
					...(!forward && more && boundary ? { older: mark("before", boundary) } : {}),
				};
			});
			const denied = "Session unavailable or transcript access denied.";
			const result = await checked(read, denied);
			if (!result) throw new ToolError(denied);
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
			withTranscript(ctx, { session: id }, (stream) => changes(ctx, stream, cursor)),
		);
}
