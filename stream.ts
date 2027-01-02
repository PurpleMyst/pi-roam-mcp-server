// One read surface for Roam's committed transcript and the plugin’s session notifications.
import {
	AssistantEntry,
	BACKGROUND_CONTEXT,
	CompactionEntry,
	checkValue,
	described,
	int,
	isChordError,
	obj,
	oneOf,
	opt,
	QUERY_MAX,
	ResetEntry,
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
import { arrival, publicBase, unavailable } from "./links.ts";
import { answerText, toolRound } from "./mentions.ts";
import { diagnostic, displayName, openSession } from "./sessions.ts";
import { type Call, checked, type Persona, sessionId, type Tool, ToolError, tool } from "./tools.ts";

type Ctx = Call["ctx"];
const State = oneOf("working", "idle", "failed", "stopped");
type State = Static<typeof State>;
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

type Row = { entry: string; at?: number; text: string } & (
	| { kind: "message"; sender: InputAuthor; to: "people" | "agent" }
	| { kind: "answer"; truncated?: true; intermediate?: true }
	| { kind: "error"; error_message?: string }
	| { kind: "aborted" | "compaction" | "reset" }
	| { kind: "request" | "reply" | "request_status"; request: string }
);

/** Never serialize a native entry, a tool call, a thinking part, or a context/mention expansion. */
function rowOf(item: EntryRecord, exact = false): Row | undefined {
	const entry = String(item.id);
	if (ChatEntry.is(item)) {
		const { author, said, sentAt } = item.data;
		return { entry, kind: "message", to: "people", sender: author, text: said, at: sentAt };
	}
	const message = item.model?.[0];
	// These entries can contain model-facing summaries and answers. Project only
	// the boundary or request ID; Request.read separately enforces visibility.
	if (CompactionEntry.is(item)) return { entry, kind: "compaction", text: "[compaction]" };
	if (ResetEntry.is(item)) return { entry, kind: "reset", text: "[reset]" };
	if (
		item.kind === "pi.things.request" ||
		item.kind === "pi.things.reply" ||
		item.kind === "pi.things.request-status"
	) {
		const data = item.data;
		if (
			!data ||
			typeof data !== "object" ||
			!("request" in data) ||
			typeof data.request !== "string" ||
			!/^[\w.-]{1,256}$/.test(data.request)
		)
			return;
		const kind =
			item.kind === "pi.things.request" ? "request" : item.kind === "pi.things.reply" ? "reply" : "request_status";
		return { entry, kind, text: `[${kind}]`, request: data.request };
	}
	const sender = inputAuthor(item);
	if (sender && message?.role === "user" && typeof message.content !== "string") {
		// Drop the harness's sender and chat blocks by position. Typed sender-like text stays verbatim.
		const text = saidParts(message.content, item)
			.map((part) => (part.type === "text" ? part.text : part.type === "image" ? "[image]" : ""))
			.join("");
		return { entry, kind: "message", to: "agent", sender, text, at: message.timestamp };
	}
	if (AssistantEntry.is(item) && message?.role === "assistant") {
		const { timestamp: at, stopReason, errorMessage } = message;
		if (stopReason === "aborted") return { entry, at, kind: "aborted", text: "[aborted]" };
		if (stopReason === "error")
			return {
				entry,
				at,
				kind: "error",
				text: "[error]",
				...(errorMessage && { error_message: diagnostic(errorMessage) }),
			};
		// As on the native transcript, reveal a referenced note even when ordinary pages group it away.
		// Do not turn it into a final answer for the session observer.
		if (exact && toolRound(message)) {
			const text = answerText(message);
			if (text.trim()) return { entry, kind: "answer", intermediate: true, text, at };
			return;
		}
		if (stopReason !== "stop" && stopReason !== "length") return;
		if (message.content.some((part) => part.type === "toolCall")) return;
		const text = answerText(message);
		if (stopReason === "length") return { entry, kind: "answer", text, at, truncated: true };
		if (text.trim()) return { entry, kind: "answer", text, at };
	}
}

const Read = obj({
	session: sessionId,
	conversation: opt(
		described(
			ConversationKey,
			"Key within this session from inspect, search or a previous read. Defaults to main; required for entry.",
		),
	),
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
function visible({ items, more }: Page, direction: Position["direction"], exact: boolean) {
	const forward = direction === "after";
	const entries: Row[] = [];
	let size = 0;
	let boundary = 0;
	for (const item of forward ? items : items.toReversed()) {
		const row = rowOf(item, exact);
		if (row) {
			const bytes =
				Buffer.byteLength(row.text) +
				(row.kind === "error" && row.error_message ? Buffer.byteLength(row.error_message) : 0);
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
			"Search readable sessions without waking workers. Pass only session, conversation and entry from a hit to roam.conversation.read. The index can lag or match hidden entries.",
		input: obj({ query: str({ min: 1, max: QUERY_MAX }), limit: opt(int({ min: 1, max: 100 })) }),
		async run({ query, limit = 25 }, { ctx }) {
			if (!query.trim() || query.includes("\0")) throw new ToolError("Enter a non-blank search query without NUL.");
			if (ctx.principal?.kind !== "person") throw new ToolError("A person is required to search sessions.");
			// SessionSearch checks live Read before ranking and again on the final hits. Its snippets can
			// contain intermediate assistant text. Only return coordinates and ACL-filtered metadata.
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
				.map(({ session, conversation, entry, place, role, messageAt }) => ({
					session,
					conversation,
					entry: String(entry),
					session_name: place.title,
					path: place.path.map(displayName),
					role,
					message_at: messageAt,
				}));
			return { hits };
		},
	}),
	tool({
		name: "roam.conversation.read",
		readOnly: false,
		destructive: false,
		openWorld: true,
		description:
			"Read messages, answers and transcript markers. Jump by entry for intermediate agent text. Can wake a worker and resume work. Default: newest on main. Keep session and conversation; follow more even on empty pages.",
		input: Read,
		async run(args, { ctx, audit }) {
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
				const { entries, more, boundary } = visible(raw, position?.direction ?? "before", target !== undefined);
				const mark = (direction: Position["direction"], entry: number) =>
					encodeCursor({ session, conversation, direction, entry });
				if (target && !entries.length) {
					// Treat gaps and hidden rows alike. Never mint a cursor beyond the observed head.
					const hidden = { ...unavailable("not_displayed"), ...about, entries, not_displayed: true };
					if (head === undefined || target > head) return hidden;
					return {
						...hidden,
						cursor: mark("after", target),
						more: target < head,
						...(target > 1 && { older: mark("before", target) }),
					};
				}
				const end = forward ? boundary || position.entry : (raw.items.at(-1)?.id ?? 0);
				return {
					...about,
					entries,
					...(target
						? arrival(await publicBase(ctx), session, ["-", "~c", conversation, "~entry", String(target)], true)
						: {}),
					cursor: mark("after", end),
					more: target ? end < (head ?? 0) : forward && more,
					...(!forward && more && boundary ? { older: mark("before", boundary) } : {}),
				};
			});
			const denied = "Session unavailable or transcript access denied.";
			const result = await checked(read, denied);
			if (!result) throw new ToolError(denied, "unavailable");
			audit?.target({
				session: result.session,
				conversation: result.conversation,
				...(target && result.entries.length ? { entry: String(target) } : {}),
			});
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
const SCAN = 20;
const CARD_RETRIES = 8;
const Checkpoint = obj({
	conversation: ConversationKey,
	entry: int({ min: 0, max: Number.MAX_SAFE_INTEGER }),
	state: State,
	retry: opt(int<EntryId>({ min: 1, max: Number.MAX_SAFE_INTEGER })),
	// 0.2 kept the entry but not a count.
	retries: opt(int({ min: 1, max: CARD_RETRIES })),
});
type Checkpoint = Static<typeof Checkpoint>;

async function changes(ctx: Ctx, stream: Stream, previous?: Checkpoint): Promise<Snapshot> {
	const { session, conversation, head, live } = stream;
	const updates: Pulse[] = [];
	const mark = (entry: number, state: State, retry?: EntryId, retries?: number) =>
		JSON.stringify({ conversation, entry, state, retry, retries } satisfies Checkpoint);
	if (!previous) return { cursor: mark(head ?? 0, stream.state), updates };
	// Entry IDs are session-wide. A change of main needn't replay the new main's whole ancestry.
	let through = previous.entry;
	const switched = previous.conversation !== conversation;
	let state = switched ? "idle" : previous.state;
	const { items, more } = await page(ctx, stream, SCAN, { direction: "after", entry: through });
	const emit = (reason: Reason, at = Date.now(), actor?: string) => {
		// Work can resume at the same entry in the same millisecond after a failed attempt.
		const id = JSON.stringify([session, conversation, through, reason, updates.length]);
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
			// A pending acknowledgement needs another tick, not an immediate catch-up page.
			// Keep preceding pulses committed; a permanently unresolved card cannot stall the feed.
			const retries = !switched && previous.retry === item.id ? (previous.retries ?? 1) : 0;
			if (attention === undefined && retries < CARD_RETRIES) {
				return { updates, more: false, cursor: mark(through, state, item.id, retries + 1) };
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
			else if (
				(message.stopReason === "stop" || message.stopReason === "length") &&
				(!live.run || item.id < (live.run.first ?? 0))
			)
				transition("idle", message.timestamp);
		}
	}
	// Do not jump ahead of a backlog. At its end, include state-only changes (e.g. a missing model).
	if (!more) transition(stream.state);
	// A lower head has no new session-wide IDs. Signal the new main for reconciliation
	// without moving the watermark backwards and replaying history on a switch back.
	if (switched && !more && !updates.length) emit(stream.state);
	return { updates, more, cursor: mark(through, state) };
}

export function observer(runtime: ServerRuntime): Observe {
	return async (who, session, cursor) => {
		// The store treats observer cursors as opaque. Retire a corrupt checkpoint
		// before waking a worker, never silently replay from an arbitrary entry.
		let previous: Checkpoint | undefined;
		if (cursor) {
			try {
				previous = JSON.parse(cursor);
			} catch {
				return null;
			}
			if (checkValue(Checkpoint, previous) !== undefined) return null;
		}
		return asPerson(runtime, who, session, (ctx, id) =>
			withTranscript(ctx, { session: id }, (stream) => changes(ctx, stream, previous)),
		);
	};
}
