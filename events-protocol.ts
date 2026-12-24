// Public MCP schema, canonical subscription identity, and the complete allow-list for outbound metadata.
import { createHash } from "node:crypto";
import { EventError, type Pulse, type Reason, reasons } from "./events-api.ts";
import { queueLimit, type Subscription } from "./events-store.ts";
import { callbackURL, validSecret } from "./events-webhook.ts";
import type { Persona } from "./tools.ts";

const sessionID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/;
const metadataID = /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,127}$/;
const reason = { type: "string", enum: reasons };
const session = {
	type: "string",
	pattern: sessionID.source,
	description: "ID of one readable Roam session, as returned by roam.session.list or roam.session.create.",
};
export const definition = {
	name: "roam.session.updated",
	description:
		"Follow messages, answers, requests and state changes in one session's main conversation. Metadata only; read the session with roam.conversation.read. Filter reasons to avoid feedback loops.",
	delivery: ["webhook"],
	inputSchema: {
		type: "object",
		required: ["session"],
		additionalProperties: false,
		properties: {
			session,
			reasons: {
				type: "array",
				items: reason,
				minItems: 1,
				maxItems: reasons.length,
				uniqueItems: true,
				description:
					"Changes to follow (default: all). Use answer for agent replies, message for person messages (including your own), attention to check roam.request.list for requests, or working/idle/failed/stopped for state changes.",
			},
		},
	},
	payloadSchema: {
		type: "object",
		required: ["session", "reason"],
		additionalProperties: false,
		properties: {
			session,
			reason,
			actor: { type: "string", description: "Sending person's ID, when present." },
			entry: { type: "string" },
			conversation: { type: "string" },
		},
	},
};

function digest(...parts: unknown[]) {
	return createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
}
function identity(who: Persona, url: string, session: string, filter: Reason[]) {
	return `sub_${digest(who.person, url, definition.name, session, filter)}`;
}
function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function validSession(value: unknown): value is string {
	return typeof value === "string" && sessionID.test(value);
}
function validReasons(value: unknown): value is Reason[] {
	return (
		Array.isArray(value) &&
		value.length > 0 &&
		value.length <= reasons.length &&
		new Set(value).size === value.length &&
		value.every((item) => reasons.includes(item))
	);
}

/** Normalize both argument order and the order of the reasons set. Secret and expiration are not identity. */
export function target(who: Persona, params: Record<string, unknown>) {
	const { name, arguments: args, delivery } = params;
	if (
		name !== definition.name ||
		!object(args) ||
		Object.keys(args).some((key) => key !== "session" && key !== "reasons") ||
		!validSession(args.session) ||
		(args.reasons !== undefined && !validReasons(args.reasons))
	) {
		throw new EventError(
			-32602,
			"Supply roam.session.updated, a single session ID and optionally a nonempty set of reasons from events/list.",
		);
	}
	if (!object(delivery) || delivery.mode !== "webhook") throw new EventError(-32602, "Expected webhook delivery.");
	const url = callbackURL(delivery.url).href;
	const filter = [...(args.reasons ?? reasons)].sort();
	const id = identity(who, url, args.session, filter);
	return { id, url, who: { person: who.person, name: who.name }, session: args.session, reasons: filter };
}

export function grant(params: Record<string, unknown>) {
	const { delivery, ttlMs, cursor } = params;
	if (!object(delivery) || !validSecret(delivery.secret))
		throw new EventError(-32602, "Expected a whsec_ signing secret with 24–64 base64-encoded key bytes.");
	if (cursor != null) throw new EventError(-32602, "This event does not support replay; omit cursor or send null.");
	if (ttlMs != null && (typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs <= 0))
		throw new EventError(-32602, "Expected a positive integer ttlMs or null.");
	const day = 86_400_000;
	return { secret: delivery.secret, ttl: Math.min(day, ttlMs ?? day) };
}

/** Never serialize an observer object, session cursor or raw internal pulse ID into an event. */
function metadata({ reason, actor, entry, conversation }: Pulse) {
	return { reason, actor, entry, conversation };
}
export function notifications(sub: Subscription, updates: Pulse[]) {
	const queue = new Map<string, Pulse>();
	for (const pulse of updates) {
		if (!sub.reasons.includes(pulse.reason)) continue;
		const id = `evt_${digest(sub.id, pulse.id, pulse.reason, pulse.at)}`;
		queue.set(id, { id, at: pulse.at, ...metadata(pulse) });
	}
	return [...queue.values()];
}
export function event(sub: Subscription) {
	const pulse = sub.queue[0];
	return {
		eventId: pulse.id,
		name: definition.name,
		timestamp: new Date(pulse.at).toISOString(),
		data: { session: sub.session, ...metadata(pulse) },
		cursor: null,
	};
}

/** Check recovered data before starting any worker or signing any notification. */
export function validSubscription(s: Subscription) {
	return (
		typeof s.who.person === "string" &&
		!!s.who.person &&
		typeof s.who.name === "string" &&
		validSession(s.session) &&
		validReasons(s.reasons) &&
		s.url === callbackURL(s.url).href &&
		s.id === identity(s.who, s.url, s.session, s.reasons) &&
		validSecret(s.secret) &&
		(s.previous === undefined || (validSecret(s.previous.secret) && Number.isSafeInteger(s.previous.until))) &&
		Number.isSafeInteger(s.expires) &&
		Math.abs(s.expires) <= 8.64e15 &&
		typeof s.cursor === "string" &&
		s.cursor.length > 0 &&
		s.cursor.length <= 65_536 &&
		Number.isSafeInteger(s.attempts) &&
		s.attempts >= 0 &&
		Number.isSafeInteger(s.retryAt) &&
		Array.isArray(s.queue) &&
		s.queue.length <= queueLimit &&
		s.queue.every(
			(p) =>
				typeof p.id === "string" &&
				/^evt_[\w-]{43}$/.test(p.id) &&
				Number.isFinite(p.at) &&
				Math.abs(p.at) <= 8.64e15 &&
				s.reasons.includes(p.reason) &&
				[p.actor, p.entry, p.conversation].every(
					(value) => value === undefined || (typeof value === "string" && metadataID.test(value)),
				),
		)
	);
}
