// The authenticated person's native Inbox. Only the built-in Question has a writable MCP form.
import {
	checkValue,
	epochNow,
	int,
	isChordError,
	obj,
	oneOf,
	opt,
	Question,
	Request,
	type RequestId,
	RequestInbox,
	type RequestView,
	type SessionId,
	type Static,
	str,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { type Call, type Tool, ToolError, tool } from "./tools.ts";

const requestId = str<RequestId>({ min: 1, max: 256 });
const card = obj({ request: requestId, toolCall: str({ min: 1, max: 400 }) });
type At = { session: SessionId; conversation: string; entry: string };

async function read(ctx: Call["ctx"], request: RequestId) {
	try {
		const held = await ctx.get(Request, { request });
		if (held.read) return { held, view: await held.read({}, ctx) };
	} catch (error) {
		if (!isChordError(error, "forbidden")) throw error;
	}
	throw new ToolError("Request not found or not visible to you.");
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

function summary(view: RequestView) {
	const { request, type, workspace, place, asker, outcome, conversation } = view;
	const actionable = waiting(view);
	return {
		request,
		type,
		workspace,
		place,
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
		throw new ToolError("Choose one of the exact answers listed by roam_request.");
	try {
		// Roam binds the person and rechecks the electorate, authority and deadline at commit.
		const outcome =
			"text" in response
				? await responder.answer({ answer: { text: response.text } }, ctx)
				: await responder.decline(response, ctx);
		return { request, status: outcome?.kind ?? "open" };
	} catch (error) {
		if (isChordError(error, "forbidden") || isChordError(error, "invalid"))
			throw new ToolError("Roam did not accept the reply. Refresh the question with roam_request.");
		throw error;
	}
}

export const decisionTools: Tool[] = [
	tool({
		name: "roam_inbox",
		description:
			"List your Roam requests, newest first. waiting (default) shows requests awaiting your reply in Roam. open also includes requests you observe or already replied to. history shows settled requests. Pass next as after in the same section. Times are Unix ms. Read details with roam_request.",
		readOnly: true,
		input: obj({
			section: opt(oneOf("waiting", "open", "history")),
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
				preview: view.description.replace(/^(.{300}).+$/su, "$1…"),
			}));
			return { section, requests, ...(next && { next }) };
		},
	}),
	tool({
		name: "roam_request",
		description:
			"Read one request by ID, including any question choices. waiting_for_you is native Roam eligibility; can_answer means you can answer or decline this question via MCP. Review other request types in Roam.",
		readOnly: true,
		input: obj({ request: requestId }),
		async run({ request }, { ctx }) {
			const { view } = await read(ctx, request);
			const form = question(view);
			const { outcome } = view;
			return {
				...summary(view),
				why: view.why,
				...(form ? { question: form.question, choices: form.choices } : { description: view.description }),
				...(form &&
					outcome?.kind === "resolved" &&
					checkValue(Question.answer, outcome.result) === undefined && { answer: outcome.result }),
				...(form && outcome?.kind === "declined" && { decline_reason: outcome.why }),
			};
		},
	}),
	tool({
		name: "roam_answer",
		description:
			"Answer a native Roam Question as yourself. Supply the exact choice when offered, otherwise free text. The first reply settles it. Agent questions share your answer in the transcript and may resume the agent. Cannot approve grants or other forms.",
		destructive: true,
		input: obj({ request: requestId, text: str({ min: 1, max: 4000 }) }),
		run: ({ request, text }, { ctx }) => reply(ctx, request, { text }),
	}),
	tool({
		name: "roam_decline",
		description:
			"Decline a native Roam Question as yourself, optionally giving a reason. The first reply settles it and may resume the asking agent. Other request types are read-only here.",
		destructive: true,
		input: obj({ request: requestId, why: opt(str({ max: 4000 })) }),
		run: ({ request, why }, { ctx }) => reply(ctx, request, why === undefined ? {} : { why }),
	}),
];
