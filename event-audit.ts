// A separate, owner-local delivery trail. Never serialize a Subscription or webhook body.
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import type { Subscription } from "./events-store.ts";

type Stage =
	| "enqueued"
	| "attempt_reserved"
	| "callback_accepted"
	| "retry_scheduled"
	| "retired_confirmed"
	| "retired_unconfirmed"
	| "gone"
	| "dropped_gone"
	| "dropped_full"
	| "dropped_access"
	| "dropped_expired"
	| "dropped_cancelled"
	| "deduplicated"
	| "observation_failed";
type Pulse = Subscription["queue"][number];
const maxPeople = 64;
type Counters = { since: string; counts: Partial<Record<Stage, number>> };

export class EventAudit {
	private path: string;
	private people = new Map<string, Counters>();
	private warnAfter = 0;
	constructor(dir: string) {
		this.path = join(dir, "event-activity.jsonl");
	}
	stats(person: string) {
		const found = this.people.get(person);
		return found ? { since: found.since, counts: { ...found.counts } } : null;
	}
	// Pulse is supplied only for native, previously authorized metadata. Inaccessible candidates
	// have aggregate-only rows: never serialize new target IDs after a failed access check.
	record(
		sub: Subscription,
		stage: Stage,
		{ pulse, attempt, count = 1 }: { pulse?: Pulse; attempt?: number; count?: number } = {},
	) {
		try {
			const person = sub.who.person;
			const at = new Date().toISOString();
			const tally = this.people.get(person) ?? { since: at, counts: {} };
			tally.counts[stage] = (tally.counts[stage] ?? 0) + count;
			this.people.delete(person);
			this.people.set(person, tally);
			if (this.people.size > maxPeople) this.people.delete(this.people.keys().next().value!);
			const line = JSON.stringify({
				schema: 2,
				at,
				kind: sub.session === null ? "roam.mentioned" : "roam.session.updated",
				subscription: sub.id,
				stage,
				count,
				attempt,
				...(pulse && {
					eventId: pulse.id,
					session: sub.session ?? pulse.session,
					reason: pulse.reason,
					conversation: pulse.conversation,
					entry: pulse.entry,
				}),
			});
			// Native metadata lengths are already validated by openStore. Bound each row separately.
			if (Buffer.byteLength(line) > 2048) throw new Error("Event activity row too large.");
			this.append(`${line}\n`);
		} catch {
			if (Date.now() >= this.warnAfter) {
				console.warn("Pi Roam MCP Server: could not record event activity.");
				this.warnAfter = Date.now() + 60_000;
			}
		}
	}
	private append(line: string) {
		const info = lstatSync(this.path, { throwIfNoEntry: false });
		const check = (stat: ReturnType<typeof fstatSync>) => {
			if (
				!stat.isFile() ||
				stat.nlink !== 1 ||
				(process.platform !== "win32" && (stat.uid !== process.getuid?.() || (Number(stat.mode) & 0o777) !== 0o600))
			)
				throw new Error("Expected a private event audit file.");
		};
		if (info) {
			check(info);
		}
		const fd = openSync(
			this.path,
			constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0),
			0o600,
		);
		try {
			check(fstatSync(fd));
			appendFileSync(fd, line);
		} finally {
			closeSync(fd);
		}
	}
}
