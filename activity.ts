// Owner-local activity trail. Never persist commands, prompts, output, arguments,
// raw correlation keys, paths, credentials or arbitrary exception messages.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	type Stats,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { AuditTarget, Persona } from "./contributions.ts";

export type LegacyActivity = { at: string; person: string; operation: string; ok: boolean };
export type AuditReason = "invalid_args" | "unavailable" | "location_changed" | "refused" | "unknown";
type Rejection = "invalid_request" | "unknown_tool" | "rate_limited";
type AttemptRun = "invalid_args" | "refused" | "returned" | "unknown";
type AttemptResult = "success" | "accepted" | "exit_nonzero" | "timeout" | "not_displayed" | "unknown" | "none";
type Reply = "prepared_ok" | "prepared_error" | "prepare_failed";
type Correlation = "request" | "cursor_in" | "cursor_out" | "cursor_older" | "file";
export type ActivityRow = LegacyActivity &
	Partial<{
		v: 2;
		call_id: string;
		server_version: string;
		finished_at: string;
		duration_ms: number;
		run_ms: number;
		run: AttemptRun;
		result: AttemptResult;
		reply: Reply;
		reason: AuditReason;
		target: AuditTarget;
		correlation: Partial<Record<Correlation, string>>;
		result_bytes: number;
		image_encoded_bytes: number;
		output_bytes: number;
		omitted_bytes: number;
		exit_code: number;
		observed: {
			state?: "working" | "idle" | "failed" | "stopped";
			count?: number;
			first_entry?: string;
			last_entry?: string;
			more?: boolean;
			offset?: number;
			limit?: number;
			next_offset?: number;
		};
	}>;
export type ActivityQuery = {
	since?: string;
	operation?: string;
	session?: string;
	call_id?: string;
	before?: string;
	limit?: number;
	counters?: boolean;
};
const SEGMENT_BYTES = 1024 * 1024;
const MAX_ROW = 4096;
const MAX_REPLY = 512 * 1024;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const ENTRY = /^(0|[1-9][0-9]{0,15})$/;
export function activityQuery(input: unknown): ActivityQuery {
	const q = object(input);
	if (
		!input ||
		input !== q ||
		Object.keys(q).some(
			(key) => !["since", "operation", "session", "call_id", "before", "limit", "counters"].includes(key),
		)
	)
		throw new Error("Invalid activity query.");
	if (
		(q.since !== undefined &&
			(typeof q.since !== "string" ||
				q.since.length > 35 ||
				!/^\d{4}-\d{2}-\d{2}T/.test(q.since) ||
				!/(Z|[+-]\d{2}:\d{2})$/.test(q.since) ||
				!Number.isFinite(Date.parse(q.since)))) ||
		(q.operation !== undefined &&
			(typeof q.operation !== "string" || !/^[a-zA-Z0-9._/-]{1,128}$/.test(q.operation))) ||
		(q.session !== undefined && (typeof q.session !== "string" || !UUID.test(q.session))) ||
		(q.call_id !== undefined && (typeof q.call_id !== "string" || !UUID.test(q.call_id))) ||
		(q.before !== undefined && (typeof q.before !== "string" || !/^\d{1,20}:\d{1,20}:\d{1,20}$/.test(q.before))) ||
		(q.limit !== undefined && (numeric(q.limit) === undefined || Number(q.limit) < 1 || Number(q.limit) > 500)) ||
		(q.counters !== undefined && typeof q.counters !== "boolean")
	)
		throw new Error("Invalid activity query filter.");
	return q as ActivityQuery;
}
function privateFile(info: Stats) {
	return info.isFile() && (info.mode & 0o077) === 0 && (process.getuid === undefined || info.uid === process.getuid());
}
function numeric(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
function entry(value: unknown): string | undefined {
	return typeof value === "string" && ENTRY.test(value) && Number.isSafeInteger(Number(value)) ? value : undefined;
}
function object(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
// Only known native ID shapes. Never copy arbitrary arguments or free text.
function targetOf(value: AuditTarget): AuditTarget {
	const target: AuditTarget = {};
	for (const kind of ["session", "workspace", "thing", "machine"] as const) {
		const id = value[kind];
		if (typeof id === "string" && UUID.test(id)) target[kind] = id;
	}
	if (target.session && entry(value.conversation) !== undefined) target.conversation = value.conversation;
	if (target.conversation !== undefined && entry(value.entry) !== undefined && value.entry !== "0")
		target.entry = value.entry;
	return target;
}
// Project only the fixed owner schema, including when reading older files.
function projectRow(value: unknown): ActivityRow | undefined {
	const r = object(value);
	if (
		typeof r.at !== "string" ||
		!Number.isFinite(Date.parse(r.at)) ||
		typeof r.person !== "string" ||
		!UUID.test(r.person) ||
		typeof r.operation !== "string" ||
		!/^[a-zA-Z0-9._/-]{1,128}$/.test(r.operation) ||
		typeof r.ok !== "boolean"
	)
		return;
	const row: ActivityRow = { at: r.at, person: r.person, operation: r.operation, ok: r.ok };
	if (r.v !== 2) return row;
	row.v = 2;
	if (typeof r.call_id === "string" && UUID.test(r.call_id)) row.call_id = r.call_id;
	if (typeof r.server_version === "string" && /^[0-9a-z.+-]{1,48}$/i.test(r.server_version))
		row.server_version = r.server_version;
	if (typeof r.finished_at === "string" && Number.isFinite(Date.parse(r.finished_at))) row.finished_at = r.finished_at;
	for (const key of [
		"duration_ms",
		"run_ms",
		"result_bytes",
		"image_encoded_bytes",
		"output_bytes",
		"omitted_bytes",
	] as const)
		row[key] = numeric(r[key]);
	if (typeof r.exit_code === "number" && Number.isSafeInteger(r.exit_code)) row.exit_code = r.exit_code;
	function allowed<T extends string>(value: unknown, list: readonly T[]): T | undefined {
		return typeof value === "string" && (list as readonly string[]).includes(value) ? (value as T) : undefined;
	}
	row.run = allowed(r.run, ["invalid_args", "refused", "returned", "unknown"]);
	row.result = allowed(r.result, [
		"success",
		"accepted",
		"exit_nonzero",
		"timeout",
		"not_displayed",
		"unknown",
		"none",
	]);
	row.reply = allowed(r.reply, ["prepared_ok", "prepared_error", "prepare_failed"]);
	row.reason = allowed(r.reason, ["invalid_args", "unavailable", "location_changed", "refused", "unknown"]);
	const target = targetOf(object(r.target) as AuditTarget);
	if (Object.keys(target).length) row.target = target;
	const correlation: NonNullable<ActivityRow["correlation"]> = {};
	for (const kind of ["request", "cursor_in", "cursor_out", "cursor_older", "file"] as const) {
		const value = object(r.correlation)[kind];
		if (typeof value === "string" && /^[a-f0-9]{32}$/.test(value)) correlation[kind] = value;
	}
	if (Object.keys(correlation).length) row.correlation = correlation;
	const o = object(r.observed);
	const observed: NonNullable<ActivityRow["observed"]> = {};
	observed.state = allowed(o.state, ["working", "idle", "failed", "stopped"]);
	for (const key of ["count", "offset", "limit", "next_offset"] as const) observed[key] = numeric(o[key]);
	observed.first_entry = entry(o.first_entry);
	observed.last_entry = entry(o.last_entry);
	if (typeof o.more === "boolean") observed.more = o.more;
	if (Object.values(observed).some((v) => v !== undefined)) row.observed = observed;
	return row;
}
function roundMs(start: number) {
	return Math.max(0, Math.round(performance.now() - start));
}
export class Attempt {
	private readonly row: ActivityRow;
	private readonly activity: Activity;
	private readonly start = performance.now();
	private done = false;
	constructor(activity: Activity, who: Persona, operation: string, version: string) {
		this.activity = activity;
		this.row = {
			at: new Date().toISOString(),
			person: who.person,
			operation,
			ok: false,
			v: 2,
			call_id: randomUUID(),
			server_version: version,
			run: "unknown",
			result: "none",
			reply: "prepare_failed",
		};
	}
	get id() {
		return this.row.call_id!;
	}
	target(target: AuditTarget) {
		try {
			const safe = targetOf({ ...this.row.target, ...target });
			if (Object.keys(safe).length) this.row.target = safe;
		} catch {
			/* telemetry must not affect an operation */
		}
	}
	correlate(kind: Correlation, value: string) {
		// An authorization/visibility witness is prerequisite; capture no raw value.
		if (!this.row.target || typeof value !== "string" || !value || value.length > 8192) return;
		try {
			const domain = kind.startsWith("cursor_") ? "cursor" : kind;
			const { session, workspace, conversation, thing, machine } = this.row.target;
			const scope = JSON.stringify([
				this.row.person,
				this.row.operation,
				session,
				workspace,
				conversation,
				thing,
				machine,
				domain,
			]);
			const fingerprint = this.activity.fingerprint(scope, value);
			this.row.correlation = { ...this.row.correlation, [kind]: fingerprint };
		} catch {
			/* audit is optional and cannot change tool behavior */
		}
	}
	returned(operation: string, result: unknown, args: unknown) {
		this.row.ok = true;
		this.row.run = "returned";
		this.row.run_ms = roundMs(this.start);
		this.row.result = "success";
		try {
			const r = object(result);
			const a = object(args);
			if (operation === "roam.shell.exec") {
				if (r.timed_out === true) this.row.result = "timeout";
				else if (typeof r.exit_code === "number" && r.exit_code !== 0) this.row.result = "exit_nonzero";
				if (typeof r.exit_code === "number" && Number.isSafeInteger(r.exit_code)) this.row.exit_code = r.exit_code;
				this.row.omitted_bytes = numeric(r.omitted_bytes);
				if (typeof r.output === "string") this.row.output_bytes = Buffer.byteLength(r.output);
			}
			if (
				(operation === "roam.conversation.send" && r.accepted === true) ||
				(operation === "roam.conversation.stop" && r.stop_requested === true)
			)
				this.row.result = "accepted";
			if (operation === "roam.conversation.read" && r.not_displayed === true) this.row.result = "not_displayed";
			const observed: NonNullable<ActivityRow["observed"]> = {};
			if (operation === "roam.session.inspect" || operation === "roam.conversation.read") {
				const state = operation === "roam.conversation.read" ? r.state : r.status;
				if (state === "working" || state === "idle" || state === "failed" || state === "stopped")
					observed.state = state;
			}
			if (operation === "roam.conversation.read" && Array.isArray(r.entries)) {
				observed.count = r.entries.length;
				observed.first_entry = entry(object(r.entries[0]).entry);
				observed.last_entry = entry(object(r.entries.at(-1)).entry);
				if (typeof r.more === "boolean") observed.more = r.more;
				if (typeof r.cursor === "string") this.correlate("cursor_out", r.cursor);
				if (typeof r.older === "string") this.correlate("cursor_older", r.older);
				if (typeof a.cursor === "string") this.correlate("cursor_in", a.cursor);
			}
			// These coordinates are bounded schema fields, not content.
			if (["roam.file.list", "roam.file.read", "roam.session.list", "roam.workspace.list"].includes(operation)) {
				observed.offset = numeric(a.offset) ?? 0;
				observed.limit = numeric(a.limit);
				observed.next_offset = numeric(r.next_offset);
			}
			const rows = r.entries ?? r.items ?? r.files ?? r.sessions ?? r.workspaces;
			if (
				Array.isArray(rows) &&
				[
					"roam.file.list",
					"roam.file.search",
					"roam.session.list",
					"roam.workspace.list",
					"roam.board.read",
				].includes(operation)
			)
				observed.count = rows.length;
			if (Object.values(observed).some((value) => value !== undefined)) this.row.observed = observed;
		} catch {
			/* telemetry must not affect an operation */
		}
	}
	failed(reason: AuditReason) {
		// Serialization/enrichment can fail *after* a mutation returned. Keep the run outcome.
		if (this.row.run !== "returned") {
			this.row.run = reason === "invalid_args" ? "invalid_args" : reason === "unknown" ? "unknown" : "refused";
			this.row.run_ms = roundMs(this.start);
			if (reason === "unknown") this.row.result = "unknown";
		}
		this.row.reason = reason;
	}
	prepared(reply: "prepared_ok" | "prepared_error", resultBytes?: number, imageBytes?: number) {
		this.row.reply = reply;
		this.row.result_bytes = numeric(resultBytes);
		this.row.image_encoded_bytes = numeric(imageBytes);
	}
	finish() {
		if (this.done) return;
		this.done = true;
		this.row.duration_ms = roundMs(this.start);
		this.row.finished_at = new Date().toISOString();
		this.activity.append(this.row);
	}
}
export class Activity {
	private path: string;
	private key?: Buffer;
	private rejected = new Map<string, Record<Rejection, number>>();
	constructor(dir: string) {
		this.path = join(dir, "activity.jsonl");
	}
	attempt(who: Persona, operation: string, version: string) {
		return new Attempt(this, who, operation, version);
	}
	reject(kind: Rejection) {
		const hour = new Date().toISOString().slice(0, 13);
		const count = this.rejected.get(hour) ?? { invalid_request: 0, unknown_tool: 0, rate_limited: 0 };
		count[kind] = Math.min(Number.MAX_SAFE_INTEGER, count[kind] + 1);
		this.rejected.set(hour, count);
		while (this.rejected.size > 24) this.rejected.delete(this.rejected.keys().next().value!);
	}
	// Keep the legacy .1 and every new archive until the owner explicitly
	// chooses retention. Each segment is bounded; queries load one at a time.
	private archives() {
		const dir = dirname(this.path),
			name = basename(this.path);
		return readdirSync(dir)
			.filter((file) => file.startsWith(name + ".") && /^[0-9]{12}$/.test(file.slice(name.length + 1)))
			.sort()
			.map((file) => join(dir, file));
	}
	private segments() {
		const legacy = this.path + ".1";
		return [...(lstatSync(legacy, { throwIfNoEntry: false }) ? [legacy] : []), ...this.archives(), this.path];
	}
	private rotate() {
		const last = this.archives().at(-1);
		const next = (last ? Number(last.slice(-12)) : 0) + 1;
		if (next > 999999999999) throw new Error("Audit archive sequence exhausted.");
		const dest = this.path + "." + String(next).padStart(12, "0");
		if (lstatSync(dest, { throwIfNoEntry: false })) throw new Error("Audit archive already exists.");
		renameSync(this.path, dest);
	}
	fingerprint(scope: string, value: string) {
		if (!this.key) {
			const path = `${this.path}.key`;
			try {
				writeFileSync(path, randomBytes(32), { flag: "wx", mode: 0o600 });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
			try {
				const info = fstatSync(fd);
				if (!privateFile(info) || info.size !== 32) throw new Error("Invalid private audit key.");
				this.key = readFileSync(fd);
			} finally {
				closeSync(fd);
			}
		}
		return createHmac("sha256", this.key).update(scope).update("\0").update(value).digest("hex").slice(0, 32);
	}
	append(row: ActivityRow) {
		try {
			const line = `${JSON.stringify(row)}\n`;
			const bytes = Buffer.byteLength(line);
			if (bytes > MAX_ROW) throw new Error("Oversized audit row.");
			const info = lstatSync(this.path, { throwIfNoEntry: false });
			if (info && !privateFile(info)) throw new Error("Expected an owned private audit log.");
			if (info && info.size + bytes > SEGMENT_BYTES) this.rotate();
			const fd = openSync(
				this.path,
				constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
				0o600,
			);
			try {
				if (!privateFile(fstatSync(fd))) throw new Error("Invalid private audit log.");
				appendFileSync(fd, line);
			} finally {
				closeSync(fd);
			}
		} catch {
			// A failed log must never turn a completed mutation into a retry.
			console.warn("Pi Roam MCP Server: could not record tool activity.");
		}
	}
	private segment(path: string) {
		const info = lstatSync(path, { throwIfNoEntry: false });
		if (!info || !privateFile(info) || info.size > SEGMENT_BYTES + MAX_ROW) return [];
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
		try {
			const actual = fstatSync(fd);
			if (!privateFile(actual) || actual.size > SEGMENT_BYTES + MAX_ROW) return [];
			const rows: { cursor: string; row: ActivityRow }[] = [];
			const lines = readFileSync(fd, "utf8").split("\n");
			for (let line = 0; line < lines.length; line++) {
				try {
					if (Buffer.byteLength(lines[line]) > MAX_ROW) continue;
					const row = projectRow(JSON.parse(lines[line]));
					if (row) rows.push({ row, cursor: `${actual.dev}:${actual.ino}:${line}` });
				} catch {
					/* skip a torn line */
				}
			}
			return rows;
		} finally {
			closeSync(fd);
		}
	}
	query(query: ActivityQuery = {}) {
		const limit = query.limit ?? 50;
		const segments = this.segments();
		const picked: ReturnType<Activity["segment"]> = [];
		let found = !query.before,
			bytes = 0,
			more = false;
		let newest: string | null = null,
			oldest: string | null = null;
		outer: for (let i = segments.length - 1; i >= 0; i--) {
			const rows = this.segment(segments[i]);
			newest ??= rows.at(-1)?.row.at ?? null;
			for (let j = rows.length - 1; j >= 0; j--) {
				const item = rows[j];
				if (!found) {
					if (item.cursor === query.before) found = true;
					continue;
				}
				const { row } = item;
				if (
					(query.since && Date.parse(row.at) < Date.parse(query.since)) ||
					(query.operation && row.operation !== query.operation) ||
					(query.session && row.target?.session !== query.session) ||
					(query.call_id && row.call_id !== query.call_id)
				)
					continue;
				bytes += Buffer.byteLength(JSON.stringify(row)) + 128;
				if (picked.length >= limit || (bytes > MAX_REPLY && picked.length)) {
					more = true;
					break outer;
				}
				picked.push(item);
			}
		}
		// Read the oldest nonempty bounded segment, not all retained history.
		for (const segment of segments) {
			oldest = this.segment(segment)[0]?.row.at ?? null;
			if (oldest) break;
		}
		picked.reverse();
		return {
			activity: picked.map(({ row }) => row),
			coverage: { oldest, newest },
			more,
			...(more ? { next_before: picked[0]?.cursor } : {}),
			...(!found ? { cursor_expired: true } : {}),
			...(query.counters
				? { rejected: Array.from(this.rejected, ([hour, count]) => ({ hour: hour + ":00:00Z", ...count })) }
				: {}),
		};
	}
	recent() {
		return this.query().activity;
	}
}
