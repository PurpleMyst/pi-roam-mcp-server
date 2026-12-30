// Only session workers report mentions. The server takes the session from the authenticated link.
import {
	arr,
	method,
	obj,
	opt,
	PersonId,
	Server,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { LABEL_MAX, MENTIONS_MAX } from "@earendil-works/pi-roam/v1/mentions";
import type { AssistantMessage } from "@earendil-works/pi-roam/v1/worker";
import { roamMcp } from "./plugin.ts";

// Match the transcript’s answerOf: separate text parts by blank lines, never include thinking.
export function answerText(message: AssistantMessage) {
	return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n");
}

// Durable starts a tool round only for toolUse with actual calls. Its committed text
// is the transcript's note; neither the calls themselves nor their results are text.
export function toolRound(message: AssistantMessage) {
	return message.stopReason === "toolUse" && message.content.some((part) => part.type === "toolCall");
}

const position = { conversation: ConversationKey, entry: str({ pattern: "^[1-9][0-9]{0,15}$" }) };
export const mentionFields = {
	...position,
	people: arr(PersonId, { min: 1, max: MENTIONS_MAX }),
	actor: opt(PersonId),
};
// The host Markdown lexer is server-only. Only the resulting IDs go into the event bridge.
const Report = union([
	obj({ ...position, people: mentionFields.people, actor: PersonId }),
	obj({
		...position,
		answer: str(),
		labels: arr(obj({ label: str({ min: 1, max: LABEL_MAX }), person: opt(PersonId) })),
	}),
]);
export type Report = Static<typeof Report>;
export const MentionFeed = roamMcp.remote("mentions", {
	version: 2,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ session: SessionId }),
	methods: { publish: method(Report) },
});
