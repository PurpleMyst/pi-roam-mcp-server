// The authenticated person's native Inbox. Only the built-in Question has a writable MCP form.
import {
	arr,
	checkValue,
	compareNames,
	described,
	epochNow,
	int,
	isChordError,
	matches,
	NO_THING,
	obj,
	oneOf,
	opt,
	type PersonId,
	QUERY_MAX,
	Question,
	QuestionFields,
	Request,
	type RequestId,
	RequestInbox,
	type RequestView,
	type SessionId,
	ShareList,
	type Static,
	str,
	until,
	Workspace,
	type WorkspaceId,
	withTicks,
	wordsOf,
} from "@earendil-works/pi-roam/v1";
import { type Call, checked, nativeKey, requestKey, type Tool, ToolError, tool, workspaceId } from "./tools.ts";

const requestId = str<RequestId>({ min: 1, max: 256 });
const card = obj({ request: requestId, toolCall: str({ min: 1, max: 400 }) });
type At = { session: SessionId; conversation: string; entry: string };

// Share lists parties, not group members. Keep only the named people this reader sees here.
async function namedPeople(ctx: Call["ctx"], workspace: WorkspaceId) {
	const share = await ctx.get(ShareList, { workspace, thing: NO_THING });
	const { rows } = await until(share.list, () => true, ctx);
	return rows.flatMap(({ party, unnamed, name, role }) =>
		party.kind === "person" && !unnamed && name.trim() ? [{ person: party.person, name, role }] : [],
	);
}

async function read(ctx: Call["ctx"], request: RequestId) {
	const refusal = "Request not found or not visible to you.";
	const held = await checked(ctx.get(Request, { request }), refusal);
	if (!held.read) throw new ToolError(refusal);
	return { held, view: await checked(held.read({}, ctx), refusal) };
}

// A voter may still have the respond tick after voting. Waiting for me excludes those votes.
function waiting(view: RequestView) {
	return view.canAnswer && !view.youAnswered && view.expiresAt > epochNow();
}

/** For committed pi.things.request entries only. Undefined asks the stream for one retry, never a notification. */
export async function needsAttention(ctx: Call["ctx"], at: At, data: unknown): Promise<boolean | undefined> {
	if (checkValue(card, data) !== undefined) return false;
	const { request, toolCall } = data as Static<typeof card>;
	try {
		const held = await ctx.get(Request, { request });
		if (!held.read) return false;
		try {
			// Only this read verifies the exact placement and transcript Read, even for a shared elevation.
			const view = await held.read({ at }, ctx);
			return view.conversation?.toolCall === toolCall && waiting(view);
		} catch (error) {
			if (!isChordError(error, "forbidden")) throw error;
		}
		// A worker can commit a card just before Things records its entry ID. Retry only a matching,
		// still-actionable request, including an acknowledgement that arrived between these two reads.
		const view = await held.read({}, ctx);
		const link = view.conversation;
		if (!waiting(view) || link?.session !== at.session || link.key !== at.conversation || link.toolCall !== toolCall)
			return false;
		return link.entry === undefined || link.entry === at.entry ? undefined : false;
	} catch (error) {
		if (isChordError(error, "forbidden")) return false;
		throw error;
	}
}

function question(view: RequestView) {
	if (view.type !== Question.name || !view.available || checkValue(Question.input, view.input) !== undefined) return;
	// Input on the wire is arbitrary JSON, checked against this exact built-in form above.
	return view.input as Static<typeof Question.input>;
}

// Paths and descriptions from other request types have no native length limit.
function clipped(text: string, limit: number) {
	if (text.length <= limit) return text;
	let end = 0;
	for (const point of text) {
		if (limit-- === 0) return `${text.slice(0, end)}…`;
		end += point.length;
	}
	return text;
}

function summary(view: RequestView) {
	const { request, type, workspace, place, asker, outcome, conversation } = view;
	const actionable = waiting(view);
	return {
		request,
		type,
		workspace,
		place: clipped(place, 1024),
		asker,
		status: outcome?.kind ?? "open",
		raised_at: view.raisedAt,
		expires_at: view.expiresAt,
		...(outcome && { closed_at: outcome.at }),
		replied: view.youAnswered,
		waiting_for_you: actionable,
		can_answer: actionable && question(view) !== undefined,
		...(conversation && { session: conversation.session, conversation: conversation.key, entry: conversation.entry }),
	};
}

async function reply(ctx: Call["ctx"], request: RequestId, response: { text: string } | { why?: string }) {
	const { held, view } = await read(ctx, request);
	const form = question(view);
	if (!form)
		throw new ToolError("Only native Questions can be answered or declined here. Review this request in Roam.");
	const responder = withTicks(held, "respond");
	if (!responder || !waiting(view)) throw new ToolError("This question is not waiting for your reply.");
	if ("text" in response && form.choices && !form.choices.includes(response.text))
		throw new ToolError("Choose one of the exact answers listed by roam.request.read.");
	// Roam binds the person and rechecks the electorate, authority and deadline at commit.
	const outcome = await checked(
		"text" in response
			? responder.answer({ answer: { text: response.text } }, ctx)
			: responder.decline(response, ctx),
		"Roam did not accept the reply. Refresh the question with roam.request.read.",
	);
	return { request, status: outcome?.kind ?? "open" };
}

export const decisionTools: Tool[] = [
	tool({
		name: "roam.person.list",
		description: "List visible people and roles in a workspace or session. Excludes groups. Not everyone can answer.",
		readOnly: true,
		input: obj({
			workspace: workspaceId,
			query: opt(described(str({ max: QUERY_MAX }), "Match name words by prefix, ignoring case and accents.")),
			offset: opt(described(int({ min: 0, max: Number.MAX_SAFE_INTEGER }), "Pass next_offset to continue.")),
			limit: opt(described(int({ min: 1, max: 100 }), "Maximum results (default 25).")),
		}),
		async run({ workspace, query = "", offset = 0, limit = 25 }, { ctx }) {
			const rows = await checked(namedPeople(ctx, workspace), "Workspace unavailable or not permitted.");
			const words = wordsOf(query);
			const visible = rows.filter(({ name }) => matches(name, words)).sort(compareNames);
			const end = offset + limit;
			return {
				people: visible.slice(offset, end),
				total: visible.length,
				...(end < visible.length && { next_offset: end }),
			};
		},
	}),
	tool({
		name: "roam.request.ask",
		description:
			"Send a Question to listed people. First reply settles it. Retry only with identical arguments and request_id.",
		destructive: true,
		input: obj({
			workspace: workspaceId,
			to: described(
				arr(str<PersonId>({ min: 1, max: 200 }), { min: 1, max: 20 }),
				"Distinct person IDs from roam.person.list here. Participant or higher required.",
			),
			question: QuestionFields.question,
			choices: QuestionFields.choices,
			why: str({ min: 1, max: 4000, pattern: "\\S" }),
			request_id: requestKey,
		}),
		async run({ workspace, to, question, choices, why, request_id }, { ctx }) {
			if (!question.trim() || choices?.some((choice) => !choice.trim()))
				throw new ToolError("Question and choices must be non-blank.");
			if (new Set(to).size !== to.length || (choices && new Set(choices).size !== choices.length))
				throw new ToolError("Use distinct recipients and distinct choices.");

			const refusal = "Cannot ask here. Check workspace access and recipients.";
			const place = await checked(ctx.get(Workspace, { workspace }), refusal);
			// Do not let guessed IDs probe membership of a group. Roam checks eligibility at commit.
			const people = await checked(namedPeople(ctx, workspace), refusal);
			const visible = new Set(people.map(({ person }) => person));
			if (!place.raise || to.some((person) => !visible.has(person))) throw new ToolError(refusal);
			// A retained key is scoped by workspace, asker and type. Never forward the raw outcome on retry.
			const input = { question, ...(choices && { choices }) };
			const { request, status } = await checked(
				place.raise({ type: Question.name, input, why, to, key: nativeKey(request_id) }, ctx),
				refusal,
			);
			return { request, status: status === "open" ? status : status.kind };
		},
	}),
	tool({
		name: "roam.request.list",
		description: "List your Inbox requests, newest first. Pass next as after in the same section.",
		readOnly: true,
		input: obj({
			section: opt(
				described(
					oneOf("waiting", "open", "history"),
					"Waiting for your reply (default), all open including observed, or settled history.",
				),
			),
			after: opt(requestId),
			limit: opt(int({ min: 1, max: 100 })),
		}),
		async run({ section = "waiting", after, limit = 20 }, { ctx }) {
			const inbox = await ctx.get(RequestInbox, {});
			const page = { limit, ...(after !== undefined && { after }) };
			const { rows, next } =
				section === "waiting"
					? await inbox.actionablePage(page, ctx)
					: await inbox.page({ ...page, closed: section === "history" }, ctx);
			const requests = rows.map((view) => ({
				...summary(view),
				preview: clipped(view.description, 300),
			}));
			return { section, requests, ...(next && { next }) };
		},
	}),
	tool({
		name: "roam.request.read",
		description: "Read a request, choices and outcome. Check can_answer before replying. Review other forms in Roam.",
		readOnly: true,
		input: obj({ request: requestId }),
		async run({ request }, { ctx }) {
			const { view } = await read(ctx, request);
			const form = question(view);
			const { outcome } = view;
			return {
				...summary(view),
				why: view.why,
				...(form
					? { question: form.question, choices: form.choices }
					: { description: clipped(view.description, 4000) }),
				...(form &&
					outcome?.kind === "resolved" &&
					checkValue(Question.answer, outcome.result) === undefined && { answer: outcome.result }),
				...(form && outcome?.kind === "declined" && { decline_reason: outcome.why }),
			};
		},
	}),
	tool({
		name: "roam.request.answer",
		description:
			"Answer a waiting Question. Use an exact choice if offered. First reply settles it and may resume the asking agent with your answer in the transcript.",
		destructive: true,
		input: obj({ request: requestId, text: str({ min: 1, max: 4000 }) }),
		run: ({ request, text }, { ctx }) => reply(ctx, request, { text }),
	}),
	tool({
		name: "roam.request.decline",
		description: "Decline a waiting Question. First reply settles it and may resume the asking agent.",
		destructive: true,
		input: obj({ request: requestId, why: opt(str({ max: 4000 })) }),
		run: ({ request, why }, { ctx }) => reply(ctx, request, why === undefined ? {} : { why }),
	}),
];
