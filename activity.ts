// A person can run a shell command without sending a chat message. Keep a small local
// activity trail for those actions too, without storing prompts, output, arguments or keys.
import { appendFileSync, readFileSync, renameSync, statSync } from "node:fs";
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
				if ((statSync(this.path, { throwIfNoEntry: false })?.size ?? 0) > 256 * 1024)
					renameSync(this.path, `${this.path}.1`);
				const line = JSON.stringify({ at, person: who.person, operation, ok });
				appendFileSync(this.path, `${line}\n`, { mode: 0o600 });
			} catch {
				console.warn("Pi Roam MCP Server: could not record tool activity.");
			}
		}
	}
	recent() {
		if (!statSync(this.path, { throwIfNoEntry: false })) return [];
		const rows = readFileSync(this.path, "utf8").trim().split("\n").slice(-50);
		return rows.flatMap((row) => {
			try {
				return [JSON.parse(row)];
			} catch {
				return [];
			}
		});
	}
}
