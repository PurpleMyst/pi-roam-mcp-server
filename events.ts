// OpenAI MCP Events for Pi Roam. One ordered delivery worker per authenticated subscription.
import { EventAudit } from "./event-audit.ts";
import { EventError, type EventOptions, type Events, type Mention } from "./events-api.ts";
import {
	definition,
	event,
	grant,
	mentioned,
	mentionPulse,
	notifications,
	target,
	validSubscription,
} from "./events-protocol.ts";
import { openStore, queueLimit, type Subscription, subscriptionLimit } from "./events-store.ts";
import { deliver, verifier } from "./events-webhook.ts";
import type { Persona } from "./tools.ts";

type Watch = { sub: Subscription; stop: AbortController; busy: boolean };
type Pending = { id: string; person: string };
type ManagedEvents = Events & {
	mention(input: Mention): Promise<void>;
	stats(person: string): {
		active: number;
		mentions: number;
		nextExpiry: number | null;
		pending: number;
		oldestAgeMs: number | null;
		delivery: ReturnType<EventAudit["stats"]>;
	};
	revoke(person: string): void;
};
const backoff = [1000, 2000, 4000];
const pagesPerTick = 5;
const pendingLimit = 8;
const pendingPerPerson = 4;
const subscriptionsPerPerson = 32;

export function openEvents({ dir, observe, canRead }: EventOptions): ManagedEvents {
	const { initial, ...store } = openStore(dir, validSubscription);
	const audit = new EventAudit(dir);
	const verify = verifier();
	const watches = new Map<string, Watch>();
	const pending = new Map<AbortController, Pending>();
	let closed = false;
	function watch(sub: Subscription) {
		watches.set(sub.id, { sub, stop: new AbortController(), busy: false });
	}
	for (const sub of initial) watch(sub);

	// Publish only committed state. No awaits inside a change; refresh can replace keys while a worker is running.
	function update(
		w: Watch,
		change: Partial<Omit<Subscription, "session" | "id">> & { cursor?: string; recent?: string[] },
	) {
		const next = { ...w.sub, ...change };
		store.put(next);
		w.sub = next;
	}
	function remove(w: Watch, reason: "dropped_expired" | "dropped_access" | "dropped_cancelled" | "gone") {
		if (w.stop.signal.aborted) return;
		store.remove(w.sub.id);
		watches.delete(w.sub.id);
		w.stop.abort();
		if (reason === "gone") {
			if (w.sub.queue.length > 1) audit.record(w.sub, "dropped_gone", { count: w.sub.queue.length - 1 });
		} else if (w.sub.queue.length) audit.record(w.sub, reason, { count: w.sub.queue.length });
	}
	function active(w: Watch) {
		if (w.stop.signal.aborted) return false;
		if (w.sub.expires > Date.now()) return true;
		remove(w, "dropped_expired");
		return false;
	}
	// Check before waking a worker and again at commit: handshakes can finish out of order.
	// Renewing an existing watch (including one from an earlier release) takes no new slot.
	function checkCapacity({ id, who }: ReturnType<typeof target>) {
		let owned = 0;
		for (const w of watches.values()) if (active(w) && w.sub.who.person === who.person) owned++;
		const current = watches.get(id);
		if (!current && (owned >= subscriptionsPerPerson || watches.size >= subscriptionLimit))
			throw new EventError(-32603, "Subscription limit reached.");
		return current;
	}
	function cancelPending(matches: (p: Pending) => boolean) {
		for (const [controller, p] of pending)
			if (matches(p)) controller.abort(new EventError(-32015, "Subscription cancelled.", { reason: "cancelled" }));
	}
	async function readable(w: Watch) {
		if (!active(w)) return false;
		const session = w.sub.session ?? w.sub.queue[0]?.session;
		if (!session) return false;
		const permitted = await canRead(w.sub.who, session);
		// Revoking one session doesn't cancel a person's other mentions.
		if (!permitted && w.sub.session !== null) remove(w, "dropped_access");
		return permitted && active(w);
	}
	async function signingKeys(w: Watch) {
		if (!(await readable(w))) return [];
		const { secret, previous } = w.sub;
		return previous && previous.until > Date.now() ? [secret, previous.secret] : [secret];
	}
	function advance(
		w: Watch,
		stage: "retired_confirmed" | "retired_unconfirmed" | "dropped_access" | "dropped_cancelled",
	) {
		const { sub } = w;
		// Commit replay protection with the dequeue, including across renewals and process restarts.
		const retired =
			sub.session === null ? { recent: [...(sub.recent ?? []), sub.queue[0].id].slice(-queueLimit) } : {};
		update(w, { queue: sub.queue.slice(1), attempts: 0, retryAt: 0, ...retired });
		audit.record(sub, stage, { pulse: stage.startsWith("dropped") ? undefined : sub.queue[0] });
	}
	async function drain(w: Watch) {
		while (active(w) && w.sub.queue.length) {
			const { attempts, retryAt } = w.sub;
			if (attempts > backoff.length) {
				advance(w, "retired_unconfirmed");
				continue;
			}
			if (retryAt > Date.now()) return;
			if (w.sub.session === null && !(await readable(w))) {
				if (active(w)) advance(w, "dropped_access");
				continue;
			}
			// Reserve an attempt *before* POST. Recovery may retry an ambiguous result with the same eventId,
			// never indefinitely. A refresh during the handshake affects both signing and subsequent settlement.
			const delay = backoff[attempts];
			update(w, { attempts: attempts + 1, retryAt: Date.now() + (delay ?? 0) });
			const attempted = w.sub;
			audit.record(attempted, "attempt_reserved", { pulse: attempted.queue[0], attempt: attempts + 1 });
			const outcome = await deliver(w.sub, event(w.sub), attempts, w.stop.signal, () => signingKeys(w));
			if (outcome === "accepted")
				audit.record(attempted, "callback_accepted", { pulse: attempted.queue[0], attempt: attempts + 1 });
			if (!active(w)) return;
			if (outcome === "gone") {
				audit.record(attempted, "gone", { pulse: attempted.queue[0], attempt: attempts + 1 });
				remove(w, "gone");
				return;
			}
			if (outcome === "retry" && delay !== undefined) {
				update(w, { retryAt: Date.now() + delay });
				audit.record(attempted, "retry_scheduled", { pulse: attempted.queue[0], attempt: attempts + 1 });
				return;
			}
			if (outcome !== "accepted" && outcome !== "cancelled")
				console.warn("Pi Roam MCP Server: webhook delivery not confirmed; retiring notification.");
			advance(
				w,
				outcome === "accepted"
					? "retired_confirmed"
					: outcome === "cancelled"
						? "dropped_cancelled"
						: "retired_unconfirmed",
			);
		}
	}
	async function poll(w: Watch) {
		if (!active(w)) return;
		if (w.sub.previous && w.sub.previous.until <= Date.now()) update(w, { previous: undefined });
		if (w.sub.session === null) return drain(w);
		// Only one page in flight. Each cursor and queue commits before delivery or another read.
		for (let i = 0; i < pagesPerTick; i++) {
			if (!(await readable(w))) return;
			if (w.sub.queue.length) return drain(w);
			const { who, session, cursor } = w.sub;
			const page = await observe(who, session, cursor);
			if (!active(w)) return;
			if (!page) {
				remove(w, "dropped_access");
				return;
			}
			if (page.cursor === cursor && !page.updates.length) return;
			update(w, { cursor: page.cursor, queue: notifications(w.sub, page.updates) });
			for (const pulse of w.sub.queue) audit.record(w.sub, "enqueued", { pulse });
			await drain(w);
			if (!page.more || page.cursor === cursor || w.sub.queue.length) return;
		}
	}
	let warnAfter = 0;
	function tick() {
		for (const w of watches.values()) {
			if (w.busy) continue;
			w.busy = true;
			void poll(w)
				.catch(() => {
					if (!closed) audit.record(w.sub, "observation_failed");
					if (!closed && Date.now() >= warnAfter) {
						console.warn(
							"Pi Roam MCP Server: session observation or durable events update unavailable; will retry.",
						);
						warnAfter = Date.now() + 60_000;
					}
				})
				.finally(() => {
					w.busy = false;
				});
		}
	}
	// The Pi may still be opening its server facets here. Let the first normal tick resume stored subscriptions.
	const timer = setInterval(tick, 1000);
	timer.unref();

	async function subscribe(who: Persona, params: Record<string, unknown>) {
		const next = target(who, params);
		const { secret, ttl } = grant(params);
		if (
			pending.size >= pendingLimit ||
			[...pending.values()].filter((p) => p.person === who.person).length >= pendingPerPerson
		)
			throw new EventError(-32603, "Too many pending subscriptions. Try again shortly.");
		checkCapacity(next);
		const controller = new AbortController();
		const { signal } = controller;
		pending.set(controller, { id: next.id, person: who.person });
		try {
			function denied(): never {
				signal.throwIfAborted();
				const w = watches.get(next.id);
				if (w) remove(w, "dropped_access");
				throw new EventError(-32602, "Session unavailable or not readable.");
			}
			// Snapshot before the HTTPS handshake. A fast run can finish during verification.
			// No subscription is published until the challenge and a fresh access check pass.
			async function start() {
				if (next.session === null) return next;
				if (!(await canRead(who, next.session))) denied();
				signal.throwIfAborted();
				const baseline = await observe(who, next.session);
				signal.throwIfAborted();
				if (!baseline) return denied();
				return { ...next, cursor: baseline.cursor };
			}
			const scope = await start();
			signal.throwIfAborted();
			await verify(who.person, next, secret, signal);
			signal.throwIfAborted();
			if (next.session !== null && !(await canRead(who, next.session))) return denied();
			signal.throwIfAborted();
			const current = checkCapacity(next);
			const now = Date.now();
			const expires = now + ttl;
			if (current) {
				const old = current.sub;
				const previous = secret !== old.secret ? { secret: old.secret, until: now + 300_000 } : old.previous;
				update(current, { who: next.who, secret, previous, expires });
			} else {
				const sub = { ...scope, secret, expires, queue: [], attempts: 0, retryAt: 0 };
				store.put(sub);
				watch(sub);
			}
			return { id: next.id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated: false };
		} finally {
			pending.delete(controller);
		}
	}
	return {
		async request(who, method, params) {
			if (closed) throw new EventError(-32603, "Events closed.");
			switch (method) {
				case "events/list":
					if (params.cursor != null) throw new EventError(-32602, "Event list has no further pages.");
					return { events: [definition, mentioned] };
				case "events/subscribe":
					return subscribe(who, params);
				case "events/unsubscribe": {
					const { id } = target(who, params);
					cancelPending((p) => p.id === id);
					const w = watches.get(id);
					if (w) remove(w, "dropped_cancelled");
					return {};
				}
				default:
					throw new EventError(-32601, "Method not found.");
			}
		},
		async mention(input) {
			// Snapshot recipients before yielding. A later subscription cannot receive earlier pings.
			const recipients = new Set(input.people);
			if (input.actor !== undefined) recipients.delete(input.actor);
			const matches = [...watches.values()].filter(
				({ sub }) => sub.session === null && recipients.has(sub.who.person),
			);
			await Promise.all(
				matches.map(async (w) => {
					if (!active(w)) return;
					if (!(await canRead(w.sub.who, input.session))) {
						audit.record(w.sub, "dropped_access");
						return;
					}
					if (!active(w)) return;
					const pulse = mentionPulse(w.sub, input);
					if (
						w.sub.session !== null ||
						w.sub.recent?.includes(pulse.id) ||
						w.sub.queue.some((p) => p.id === pulse.id)
					) {
						audit.record(w.sub, "deduplicated");
						return;
					}
					if (w.sub.queue.length >= queueLimit) {
						audit.record(w.sub, "dropped_full");
						console.warn("Pi Roam MCP Server: mention queue full; dropping new notification.");
						return;
					}
					update(w, { queue: [...w.sub.queue, pulse] });
					audit.record(w.sub, "enqueued", { pulse });
				}),
			);
		},
		stats(person) {
			let active = 0;
			let mentions = 0;
			let nextExpiry: number | null = null;
			let pending = 0;
			let oldestAgeMs: number | null = null;
			const now = Date.now();
			for (const { sub } of watches.values()) {
				if (sub.who.person !== person || sub.expires <= now) continue;
				active++;
				pending += sub.queue.length;
				for (const pulse of sub.queue) oldestAgeMs = Math.max(oldestAgeMs ?? 0, now - pulse.at);
				if (sub.session === null) mentions++;
				if (nextExpiry === null || sub.expires < nextExpiry) nextExpiry = sub.expires;
			}
			return { active, mentions, nextExpiry, pending, oldestAgeMs, delivery: audit.stats(person) };
		},
		revoke(person) {
			cancelPending((p) => p.person === person);
			for (const w of watches.values()) if (w.sub.who.person === person) remove(w, "dropped_cancelled");
		},
		close() {
			if (closed) return;
			closed = true;
			clearInterval(timer);
			cancelPending(() => true);
			for (const w of watches.values()) w.stop.abort();
			watches.clear();
			store.close();
		},
	};
}
