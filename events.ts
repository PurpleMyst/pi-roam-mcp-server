// OpenAI MCP Events for Pi Roam. One ordered delivery worker per authenticated session subscription.
import { EventError, type EventOptions, type Events } from "./events-api.ts";
import { definition, event, grant, notifications, target, validSubscription } from "./events-protocol.ts";
import { openStore, type Subscription, subscriptionLimit } from "./events-store.ts";
import { deliver, verifier } from "./events-webhook.ts";
import type { Persona } from "./tools.ts";

type Watch = { sub: Subscription; stop: AbortController; busy: boolean };
type Pending = { id: string; person: string };
type ManagedEvents = Events & {
	stats(person: string): { active: number; nextExpiry: number | null };
	revoke(person: string): void;
};
const backoff = [1000, 2000, 4000];
const pagesPerTick = 5;
const pendingLimit = 8;
const pendingPerPerson = 4;
const subscriptionsPerPerson = 32;

export function openEvents({ dir, observe, canRead }: EventOptions): ManagedEvents {
	const { initial, ...store } = openStore(dir, validSubscription);
	const verify = verifier();
	const watches = new Map<string, Watch>();
	const pending = new Map<AbortController, Pending>();
	let closed = false;
	function watch(sub: Subscription) {
		watches.set(sub.id, { sub, stop: new AbortController(), busy: false });
	}
	for (const sub of initial) watch(sub);

	// Publish only committed state. No awaits inside a change; refresh can replace keys while a worker is running.
	function update(w: Watch, change: Partial<Subscription>) {
		const next = { ...w.sub, ...change };
		store.put(next);
		w.sub = next;
	}
	function remove(w: Watch) {
		if (w.stop.signal.aborted) return;
		store.remove(w.sub.id);
		watches.delete(w.sub.id);
		w.stop.abort();
	}
	function active(w: Watch) {
		if (w.stop.signal.aborted) return false;
		if (w.sub.expires > Date.now()) return true;
		remove(w);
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
		const permitted = await canRead(w.sub.who, w.sub.session);
		if (!permitted) remove(w);
		return active(w);
	}
	async function signingKeys(w: Watch) {
		if (!(await readable(w))) return [];
		const { secret, previous } = w.sub;
		return previous && previous.until > Date.now() ? [secret, previous.secret] : [secret];
	}
	function advance(w: Watch) {
		update(w, { queue: w.sub.queue.slice(1), attempts: 0, retryAt: 0 });
	}
	async function drain(w: Watch) {
		while (active(w) && w.sub.queue.length) {
			const { attempts, retryAt } = w.sub;
			if (attempts > backoff.length) {
				advance(w);
				continue;
			}
			if (retryAt > Date.now()) return;
			// Reserve an attempt *before* POST. Recovery may retry an ambiguous result with the same eventId,
			// never indefinitely. A refresh during the handshake affects both signing and subsequent settlement.
			const delay = backoff[attempts];
			update(w, { attempts: attempts + 1, retryAt: Date.now() + (delay ?? 0) });
			const outcome = await deliver(w.sub, event(w.sub), attempts, w.stop.signal, () => signingKeys(w));
			if (!active(w)) return;
			if (outcome === "gone") {
				remove(w);
				return;
			}
			if (outcome === "retry" && delay !== undefined) {
				update(w, { retryAt: Date.now() + delay });
				return;
			}
			if (outcome !== "accepted")
				console.warn("Pi Roam MCP Server: webhook delivery not confirmed; retiring notification.");
			advance(w);
		}
	}
	async function poll(w: Watch) {
		// Only one page in flight. Each cursor and queue commits before delivery or another read.
		for (let i = 0; i < pagesPerTick; i++) {
			if (!(await readable(w))) return;
			if (w.sub.previous && w.sub.previous.until <= Date.now()) update(w, { previous: undefined });
			if (w.sub.queue.length) return drain(w);
			const { who, session, cursor } = w.sub;
			const page = await observe(who, session, cursor);
			if (!active(w)) return;
			if (!page) {
				remove(w);
				return;
			}
			if (page.cursor === cursor && !page.updates.length) return;
			update(w, { cursor: page.cursor, queue: notifications(w.sub, page.updates) });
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
				if (w) remove(w);
				throw new EventError(-32602, "Session unavailable or not readable.");
			}
			if (!(await canRead(who, next.session))) denied();
			signal.throwIfAborted();
			// Snapshot before the HTTPS handshake. A fast run can finish during verification.
			// No subscription is published until the challenge and a fresh access check pass.
			const baseline = await observe(who, next.session);
			signal.throwIfAborted();
			if (!baseline) return denied();
			await verify(who.person, next, secret, signal);
			signal.throwIfAborted();
			if (!(await canRead(who, next.session))) return denied();
			signal.throwIfAborted();
			const current = checkCapacity(next);
			const now = Date.now();
			const expires = now + ttl;
			if (current) {
				const old = current.sub;
				const previous = secret !== old.secret ? { secret: old.secret, until: now + 300_000 } : old.previous;
				update(current, { ...next, secret, previous, expires });
			} else {
				const sub = { ...next, secret, expires, cursor: baseline.cursor, queue: [], attempts: 0, retryAt: 0 };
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
					return { events: [definition] };
				case "events/subscribe":
					return subscribe(who, params);
				case "events/unsubscribe": {
					const { id } = target(who, params);
					cancelPending((p) => p.id === id);
					const w = watches.get(id);
					if (w) remove(w);
					return {};
				}
				default:
					throw new EventError(-32601, "Method not found.");
			}
		},
		stats(person) {
			let active = 0;
			let nextExpiry: number | null = null;
			const now = Date.now();
			for (const { sub } of watches.values()) {
				if (sub.who.person !== person || sub.expires <= now) continue;
				active++;
				if (nextExpiry === null || sub.expires < nextExpiry) nextExpiry = sub.expires;
			}
			return { active, nextExpiry };
		},
		revoke(person) {
			cancelPending((p) => p.person === person);
			for (const w of watches.values()) if (w.sub.who.person === person) remove(w);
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
