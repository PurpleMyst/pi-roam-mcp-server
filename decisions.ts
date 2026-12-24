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

const placeId = described(workspaceId, "Workspace or session ID.");
const requestId = described(
	str<RequestId>({ min: 1, max: 256 }),
	"Request ID from roam.request.list or roam.request.ask.",
);
const nonBlank = str({ min: 1, max: 4000, pattern: "\\S" });
const card = obj({ request: requestId, toolCall: str({ min: 1, max: 400 }) });
type At = { session: SessionId; conversation: string; entry: string };

// Share lists parties, not group members. Keep only the named people this reader sees here.
async function namedPeople(ctx: Call["ctx"], workspace: WorkspaceId) {
	const share = await ctx.get(ShareList, { workspace, thing: NO_THING });
	const { rows } = await until(share.list, () => true, ctx);
	return rows.flatMap(({ party, unnamed, name, role, owner, elevation }) => {
		if (party.kind !== "person" || unnamed || !name.trim()) return [];
		// Describe the role without introducing another party (the elevation's setter).
		const info = elevation && {
			from: elevation.from,
			until: elevation.until,
			decides: elevation.decides,
			under: elevation.under,
		};
		return [{ person: party.person, name, role, owner, elevation: info }];
	});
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

/** For committed pi.things.request entries only. Undefined asks the stream for a later retry, never a notification. */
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

function summary(view: RequestView, form: ReturnType<typeof question>) {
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
		can_answer: actionable && form !== undefined,
		can_withdraw: view.canWithdraw && form !== undefined,
		// The native form bounds the question and all choices; never clip an exact answer.
		...(form && { question: form.question, choices: form.choices }),
		...(conversation && { session: conversation.session, conversation: conversation.key, entry: conversation.entry }),
	};
}

// RequestView alone applies the reader's tally policy. A decline appears as a null answer.
function questionAnswers(rows: RequestView["answers"]) {
	return rows?.filter(({ answer }) => answer === null || checkValue(Question.answer, answer) === undefined);
}

function questionReplies({ yourAnswer, answers, outcome }: RequestView) {
	return {
		answers: questionAnswers(answers),
		...(checkValue(Question.answer, yourAnswer) === undefined && { your_answer: yourAnswer }),
		...(outcome?.kind === "resolved" &&
			checkValue(Question.answer, outcome.result) === undefined && { answer: outcome.result }),
		// Unlike the current tally, these names are snapshots from settlement.
		...((outcome?.kind === "resolved" || outcome?.kind === "expired") && {
			outcome_answers: questionAnswers(outcome.answers),
		}),
		...(outcome?.kind === "declined" && {
			decline_reason: outcome.why,
			declined_by: outcome.by,
			declined_by_name: outcome.name,
		}),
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
		description: "List visible people, roles, owner status and elevations. Excludes groups. Not everyone can answer.",
		readOnly: true,
		input: obj({
			workspace: placeId,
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
		destructive: false,
		input: obj({
			workspace: placeId,
			to: described(
				arr(str<PersonId>({ min: 1, max: 200 }), { min: 1, max: 20 }),
				"Distinct IDs from roam.person.list here. Participant or higher. Roam may require asking an owner separately.",
			),
			question: QuestionFields.question,
			choices: QuestionFields.choices,
			why: described(nonBlank, "Reason shown to recipients."),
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
			const visible = new Map(people.map(({ person, owner }) => [person, owner]));
			if (!place.raise || to.some((person) => !visible.has(person))) throw new ToolError(refusal);
			// Share always shows an owner as Admin. Only Roam knows if they also qualify without that automatic row.
			const withOwner = to.length > 1 && to.some((person) => visible.get(person));
			// A retained key is scoped by workspace, asker and type. Never forward the raw outcome on retry.
			const input = { question, ...(choices && { choices }) };
			const { request, status } = await checked(
				place.raise({ type: Question.name, input, why, to, key: nativeKey(request_id) }, ctx),
				withOwner ? `${refusal} Roam may require asking an owner separately.` : refusal,
			);
			return { request, status: status === "open" ? status : status.kind };
		},
	}),
	tool({
		name: "roam.request.list",
		description:
			"List your Inbox, newest first, including Questions and exact choices. Check can_answer before replying.",
		readOnly: true,
		input: obj({
			section: opt(
				described(
					oneOf("waiting", "open", "history"),
					"Waiting for your reply (default), all open including observed, or settled history.",
				),
			),
			after: opt(described(requestId, "Pass next from the same section.")),
			limit: opt(described(int({ min: 1, max: 100 }), "Maximum results (default 20).")),
		}),
		async run({ section = "waiting", after, limit = 20 }, { ctx }) {
			const refusal = "Inbox unavailable. Check access and pass next as after only within the same section.";
			const inbox = await checked(ctx.get(RequestInbox, {}), refusal);
			const page = { limit, ...(after !== undefined && { after }) };
			const { rows, next } = await checked(
				section === "waiting"
					? inbox.actionablePage(page, ctx)
					: inbox.page({ ...page, closed: section === "history" }, ctx),
				refusal,
			);
			const requests = rows.map((view) => ({
				...summary(view, question(view)),
				preview: clipped(view.description, 300),
			}));
			return { section, requests, ...(next && { next }) };
		},
	}),
	tool({
		name: "roam.request.read",
		description: "Read a request, tally and outcome. Check can_answer or can_withdraw. Review non-Questions in Roam.",
		readOnly: true,
		input: obj({ request: requestId }),
		async run({ request }, { ctx }) {
			const { view } = await read(ctx, request);
			const form = question(view);
			return {
				...summary(view, form),
				why: view.why,
				eligible: view.eligible,
				answered: view.answered,
				declined: view.declined,
				you_declined: view.youDeclined,
				...(view.outcome?.kind === "closed" && { closed_reason: view.outcome.why }),
				...(form ? questionReplies(view) : { description: clipped(view.description, 4000) }),
			};
		},
	}),
	tool({
		name: "roam.request.answer",
		description:
			"Answer a waiting Question. Use an exact choice if offered. First reply settles it and may resume the asking agent with your answer in the transcript.",
		destructive: true,
		openWorld: true,
		input: obj({ request: requestId, text: nonBlank }),
		run: ({ request, text }, { ctx }) => reply(ctx, request, { text }),
	}),
	tool({
		name: "roam.request.decline",
		description: "Decline a waiting Question. First reply settles it and may resume the asking agent.",
		destructive: true,
		openWorld: true,
		input: obj({ request: requestId, why: opt(str({ max: 4000 })) }),
		run: ({ request, why }, { ctx }) => reply(ctx, request, why === undefined ? {} : { why }),
	}),
	tool({
		name: "roam.request.withdraw",
		description: "Close an open Question you asked. Check can_withdraw first. A racing reply may settle it instead.",
		destructive: true,
		input: obj({ request: requestId }),
		async run({ request }, { ctx }) {
			const { held, view } = await read(ctx, request);
			const asker = withTicks(held, "ask");
			if (!asker || !view.canWithdraw || !question(view))
				throw new ToolError("Cannot withdraw. Only an open Question you asked can be withdrawn here.");
			// Roam rechecks the asker and may return an already settled outcome. Report only its status.
			const outcome = await checked(asker.withdraw({}, ctx), "Cannot withdraw. Refresh with roam.request.read.");
			return { request, status: outcome.kind };
		},
	}),
];
