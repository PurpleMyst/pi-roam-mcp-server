// Public MCP schema, canonical subscription identity, and the complete allow-list for outbound metadata.
import { createHash } from "node:crypto";
import { EventError, type Mention, type Pulse, type Reason, reasons } from "./events-api.ts";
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

export const mentioned = {
	name: "roam.mentioned",
	description:
		"Notify me about chat or prompt mentions and completed main-agent @name mentions, including progress before tools finish. Read the indicated entry with roam.conversation.read. No message content, self-mentions or ordinary replies.",
	delivery: ["webhook"],
	inputSchema: { type: "object", properties: {}, additionalProperties: false },
	payloadSchema: {
		type: "object",
		required: ["session", "conversation", "entry", "reason"],
		additionalProperties: false,
		properties: {
			...definition.payloadSchema.properties,
			reason: { type: "string", enum: ["message", "answer"] },
		},
	},
};

function digest(...parts: unknown[]) {
	return createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
}
function identity(who: Persona, url: string, scope: { session: string; reasons: Reason[] } | { session: null }) {
	return scope.session === null
		? `sub_${digest(who.person, url, mentioned.name)}`
		: `sub_${digest(who.person, url, definition.name, scope.session, scope.reasons)}`;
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

function scopeOf({ name, arguments: args = {} }: Record<string, unknown>) {
	if (name === mentioned.name) {
		if (!object(args) || Object.keys(args).length)
			throw new EventError(-32602, "roam.mentioned takes no arguments; it follows only the connected person.");
		return { session: null };
	}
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
	return { session: args.session, reasons: [...(args.reasons ?? reasons)].sort() };
}

/** Normalize both argument order and the order of the reasons set. Secret and expiration are not identity. */
export function target(who: Persona, params: Record<string, unknown>) {
	const scope = scopeOf(params);
	const { delivery } = params;
	if (!object(delivery) || delivery.mode !== "webhook") throw new EventError(-32602, "Expected webhook delivery.");
	const url = callbackURL(delivery.url).href;
	return { id: identity(who, url, scope), url, who: { person: who.person, name: who.name }, ...scope };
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
export function notifications(sub: Subscription & { session: string }, updates: Pulse[]) {
	const queue = new Map<string, Pulse>();
	for (const pulse of updates) {
		if (!sub.reasons.includes(pulse.reason)) continue;
		const id = `evt_${digest(sub.id, pulse.id, pulse.reason, pulse.at)}`;
		queue.set(id, { id, at: pulse.at, ...metadata(pulse) });
	}
	return [...queue.values()];
}
export function mentionPulse(sub: Subscription, { session, conversation, entry, actor }: Mention) {
	const id = `evt_${digest(sub.id, session, conversation, entry)}`;
	const reason: Reason = actor === undefined ? "answer" : "message";
	return { id, at: Date.now(), session, conversation, entry, reason, actor };
}
export function event(sub: Subscription) {
	const pulse = sub.queue[0];
	return {
		eventId: pulse.id,
		name: sub.session === null ? mentioned.name : definition.name,
		timestamp: new Date(pulse.at).toISOString(),
		data: { session: sub.session ?? pulse.session, ...metadata(pulse) },
		cursor: null,
	};
}

/** Check recovered data before starting any worker or signing any notification. */
export function validSubscription(s: Subscription) {
	return (
		typeof s.who.person === "string" &&
		!!s.who.person &&
		typeof s.who.name === "string" &&
		(s.session === null
			? s.recent === undefined ||
				(Array.isArray(s.recent) &&
					s.recent.length <= queueLimit &&
					s.recent.every((id) => typeof id === "string" && /^evt_[\w-]{43}$/.test(id)))
			: validSession(s.session) &&
				validReasons(s.reasons) &&
				typeof s.cursor === "string" &&
				s.cursor.length > 0 &&
				s.cursor.length <= 65_536) &&
		s.url === callbackURL(s.url).href &&
		s.id === identity(s.who, s.url, s) &&
		validSecret(s.secret) &&
		(s.previous === undefined || (validSecret(s.previous.secret) && Number.isSafeInteger(s.previous.until))) &&
		Number.isSafeInteger(s.expires) &&
		Math.abs(s.expires) <= 8.64e15 &&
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
				(s.session === null
					? validSession(p.session) &&
						!!p.entry &&
						!!p.conversation &&
						p.actor !== s.who.person &&
						p.reason === (p.actor === undefined ? "answer" : "message")
					: s.reasons.includes(p.reason)) &&
				[p.actor, p.entry, p.conversation].every(
					(value) => value === undefined || (typeof value === "string" && metadataID.test(value)),
				),
		)
	);
}
