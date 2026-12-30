// A subscription's cursor, retry state and pending notifications commit in one SQLite row.
import { closeSync, lstatSync, mkdirSync, openSync, type Stats } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Pulse, Reason } from "./events-api.ts";
import type { Persona } from "./tools.ts";

export const subscriptionLimit = 64;
export const queueLimit = 64;
// A mention watch has no transcript cursor. Keep only opaque IDs for recent, retired reports.
export type Subscription = (
	| { session: string; reasons: Reason[]; cursor: string }
	| { session: null; recent?: string[] }
) & {
	id: string;
	who: Persona;
	url: string;
	secret: string;
	previous?: { secret: string; until: number };
	expires: number;
	queue: (Pulse & { session?: string })[];
	// Only the queue head can be in flight. A crash consumes one attempt, not the whole notification.
	attempts: number;
	retryAt: number;
};

function checkPrivate(stat: Stats, directory: boolean) {
	if (
		!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) ||
		(process.platform !== "win32" &&
			(stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== (directory ? 0o700 : 0o600)))
	) {
		throw new Error("Pi Roam MCP Server needs an owned, private events directory (0700) and database (0600).");
	}
}

/** One owner per Pi. Opening the same database twice must not create competing delivery workers. */
export function openStore(dir: string, validate: (sub: Subscription) => boolean) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	checkPrivate(lstatSync(dir), true);
	const path = join(dir, "events.sqlite");
	// Create exclusively; lstat rejects links. On POSIX, closing even a permission-check fd
	// on an existing database drops the process's SQLite locks on that file.
	try {
		closeSync(openSync(path, "wx", 0o600));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	checkPrivate(lstatSync(path), false);
	// Wait briefly for a transient external lock. Never start a competing worker.
	const db = new DatabaseSync(path, { timeout: 250 });
	try {
		db.exec(
			// TRUNCATE removes retired secrets from the rollback journal even while holding the exclusive lock.
			"PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA journal_mode=TRUNCATE; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;",
		);
		const version = db.prepare("PRAGMA user_version").get()?.user_version;
		if (version === 0)
			db.exec(
				"CREATE TABLE subscriptions(id TEXT PRIMARY KEY, body TEXT NOT NULL CHECK(length(body)<=262144)) STRICT; PRAGMA user_version=1;",
			);
		else if (version !== 1) throw new Error("Unsupported Pi Roam MCP Server events database version.");
		const initial: Subscription[] = [];
		const invalid: string[] = [];
		for (const { id, body } of db.prepare("SELECT id,body FROM subscriptions").iterate()) {
			let sub: Subscription;
			try {
				sub = JSON.parse(String(body));
				if (sub.id !== id || !validate(sub)) throw new Error();
			} catch {
				invalid.push(String(id));
				continue;
			}
			if (initial.length >= subscriptionLimit) throw new Error("Too many stored Pi Roam MCP Server subscriptions.");
			initial.push(sub);
		}
		// Finish the scan before deleting. SQLite errors are fatal; only bad row data is recoverable.
		const remove = db.prepare("DELETE FROM subscriptions WHERE id=?");
		for (const id of invalid) remove.run(id);
		db.exec("COMMIT;");
		if (invalid.length)
			console.warn(
				"Pi Roam MCP Server: removed invalid event subscription data. Check subscriptions and resubscribe if needed.",
			);
		const put = db.prepare(
			"INSERT INTO subscriptions VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
		);
		return {
			initial,
			put(sub: Subscription) {
				if (!validate(sub)) throw new Error("Invalid Pi Roam MCP Server subscription update.");
				put.run(sub.id, JSON.stringify(sub));
			},
			remove(id: string) {
				remove.run(id);
			},
			close() {
				db.close();
			},
		};
	} catch (error) {
		db.close();
		throw error;
	}
}
