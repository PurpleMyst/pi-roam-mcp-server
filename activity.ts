// A person can run a shell command without sending a chat message. Keep a small local
// activity trail for those actions too, without storing prompts, output, arguments or keys.
import { appendFileSync, lstatSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { Persona } from "./tools.ts";

export class Activity {
	private path: string;
	constructor(dir: string) {
		this.path = join(dir, "activity.jsonl");
	}
	async track(who: Persona, operation: string, invoke: () => Promise<unknown>) {
		const at = new Date().toISOString();
		let ok = false;
		try {
			const result = await invoke();
			ok = true;
			return result;
		} finally {
			// A failed log must never turn a completed mutation into a retry.
			try {
				this.append(JSON.stringify({ at, person: who.person, operation, ok }));
			} catch {
				console.warn("Pi Roam MCP Server: could not record tool activity.");
			}
		}
	}
	private append(line: string) {
		const info = lstatSync(this.path, { throwIfNoEntry: false });
		if (info && !info.isFile()) throw new Error("Expected a regular activity log.");
		if (info && info.size > 256 * 1024) renameSync(this.path, `${this.path}.1`);
		appendFileSync(this.path, `${line}\n`, { mode: 0o600 });
	}
	recent() {
		const rows: { at: string; person: string; operation: string; ok: boolean }[] = [];
		for (const path of [this.path, `${this.path}.1`]) {
			if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
			const lines = readFileSync(path, "utf8").trimEnd().split("\n");
			while (lines.length && rows.length < 50) {
				try {
					const { at, person, operation, ok } = JSON.parse(lines.pop()!);
					if (
						typeof at === "string" &&
						typeof person === "string" &&
						typeof operation === "string" &&
						typeof ok === "boolean"
					)
						rows.push({ at, person, operation, ok });
				} catch {
					// Skip a torn line.
				}
			}
			if (rows.length === 50) break;
		}
		return rows.reverse();
	}
}
