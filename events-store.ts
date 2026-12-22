// A subscription's cursor, retry state and pending notifications commit in one SQLite row.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, type Stats } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Pulse, Reason } from "./events-api.ts";
import type { Persona } from "./tools.ts";

export const subscriptionLimit = 64;
export const queueLimit = 64;
export type Subscription = {
	id: string;
	who: Persona;
	session: string;
	reasons: Reason[];
	url: string;
	secret: string;
	previous?: { secret: string; until: number };
	expires: number;
	cursor: string;
	queue: Pulse[];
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
	const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
	try {
		checkPrivate(fstatSync(fd), false);
	} finally {
		closeSync(fd);
	}
	const db = new DatabaseSync(path);
	try {
		db.exec(
			// TRUNCATE removes retired secrets from the rollback journal even while holding the exclusive lock.
			"PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA journal_mode=TRUNCATE; PRAGMA locking_mode=EXCLUSIVE;",
		);
		const version = db.prepare("PRAGMA user_version").get()?.user_version;
		if (version === 0)
			db.exec(
				"BEGIN EXCLUSIVE; CREATE TABLE subscriptions(id TEXT PRIMARY KEY, body TEXT NOT NULL CHECK(length(body)<=262144)) STRICT; PRAGMA user_version=1; COMMIT;",
			);
		else if (version !== 1) throw new Error("Unsupported Pi Roam MCP Server events database version.");
		// Acquire the exclusive lock even when a restarted server has no mutations yet.
		db.exec("BEGIN EXCLUSIVE; COMMIT;");
		const initial: Subscription[] = [];
		try {
			for (const { id, body } of db.prepare("SELECT id,body FROM subscriptions").iterate()) {
				const sub: Subscription = JSON.parse(String(body));
				if (initial.length >= subscriptionLimit || sub.id !== id || !validate(sub)) throw new Error();
				initial.push(sub);
			}
		} catch {
			throw new Error("Invalid Pi Roam MCP Server subscription data.");
		}
		const put = db.prepare(
			"INSERT INTO subscriptions VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
		);
		const remove = db.prepare("DELETE FROM subscriptions WHERE id=?");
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
