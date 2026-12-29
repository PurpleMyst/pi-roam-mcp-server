import type { Persona } from "./tools.ts";
// One native main conversation on a session. No commands or task IDs in event data.
export const reasons = ["message", "answer", "working", "idle", "attention", "failed", "stopped"] as const;
export type Reason = (typeof reasons)[number];
export type Pulse = { id: string; reason: Reason; at: number; actor?: string; entry?: string; conversation?: string };
// A committed message or explicitly addressed answer. Recipients never go on the wire.
export type Mention = { session: string; conversation: string; entry: string; actor?: string; people: string[] };
// more = another page is ready now; omit while waiting for an external acknowledgement.
export type Snapshot = { cursor: string; updates: Pulse[]; more?: boolean };
// Empty cursor = establish initial baseline only. Null = no access/missing; throw = transient, retry later.
export type Observe = (who: Persona, session: string, cursor?: string) => Promise<Snapshot | null>;
export type EventOptions = {
	dir: string;
	observe: Observe;
	canRead: (who: Persona, session: string) => Promise<boolean>;
};
export interface Events {
	request(who: Persona, method: string, params: Record<string, unknown>): Promise<unknown>;
	close(): void;
}
export class EventError extends Error {
	readonly code: number;
	readonly data?: { reason: string };
	constructor(code: number, message: string, data?: { reason: string }) {
		super(message);
		this.code = code;
		this.data = data;
	}
}
