import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PersonId } from "@earendil-works/pi-roam/v1";
import { Activity, activityQuery } from "../activity.ts";

const person = { person: "01900000-0000-7000-8000-000000000001" as PersonId, name: "private-name" };
const session = "01900000-0000-7000-8000-000000000002";
const machine = "01900000-0000-7000-8000-000000000003";
function fixture(t: { after(fn: () => void): void }) {
	const base = mkdtempSync(join(tmpdir(), "prms-activity-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const dir = join(base, "private");
	mkdirSync(dir, { mode: 0o700 });
	return { dir, activity: new Activity(dir) };
}
test("terminal audit distinguishes command exit, timeout, accepted receipt and reply preparation failure without recording content", (t) => {
	const { dir, activity } = fixture(t);
	const make = (op: string) => {
		const call = activity.attempt(person, op, "0.6.0");
		call.target({ session, conversation: "1", machine });
		return call;
	};
	const shell = make("roam.shell.exec");
	shell.returned(
		"roam.shell.exec",
		{ output: "secret-output", exit_code: 7, timed_out: false, omitted_bytes: 420 },
		{ command: "secret-command" },
	);
	shell.prepared("prepared_ok", 82);
	shell.finish();
	const timeout = make("roam.shell.exec");
	timeout.returned("roam.shell.exec", { output: "secret-timeout", timed_out: true, exit_code: null }, {});
	timeout.prepared("prepared_ok");
	timeout.finish();
	const send = make("roam.conversation.send");
	send.correlate("request", "secret-request");
	send.returned("roam.conversation.send", { accepted: true }, { text: "secret-message" });
	send.failed("unknown");
	send.prepared("prepared_error");
	send.finish();
	const invalid = activity.attempt(person, "roam.shell.exec", "0.6.0");
	invalid.failed("invalid_args");
	invalid.prepared("prepared_error");
	invalid.finish();
	const rows = activity.recent();
	assert.deepEqual(
		rows.map(({ run, result, reply }) => [run, result, reply]),
		[
			["returned", "exit_nonzero", "prepared_ok"],
			["returned", "timeout", "prepared_ok"],
			["returned", "accepted", "prepared_error"],
			["invalid_args", "none", "prepared_error"],
		],
	);
	assert.equal(rows[0].output_bytes, 13);
	assert.equal(rows[0].omitted_bytes, 420);
	assert.equal(rows[0].result_bytes, 82);
	assert.equal(rows[0].target?.session, session);
	assert.equal(rows[3].target, undefined);
	const duplicate = new Activity(dir).attempt(person, "roam.conversation.send", "0.6.0");
	duplicate.target({ session, conversation: "1", machine });
	duplicate.correlate("request", "secret-request");
	duplicate.finish();
	assert.equal(activity.recent().at(-1)?.correlation?.request, rows[2].correlation?.request);
	const log = readFileSync(join(dir, "activity.jsonl"), "utf8");
	assert.ok(!log.includes("secret-") && !log.includes("private-name"));
	assert.equal(statSync(join(dir, "activity.jsonl")).mode & 0o777, 0o600);
	assert.equal(statSync(join(dir, "activity.jsonl.key")).mode & 0o777, 0o600);
	assert.ok(rows[0].duration_ms! >= 0);
});

test("non-destructive rotation, legacy rows, owner filters and cursor pagination", (t) => {
	const { dir, activity } = fixture(t);
	const legacy = { at: "2026-01-01T00:00:00Z", person: person.person, operation: "roam.person.self", ok: true };
	writeFileSync(join(dir, "activity.jsonl.1"), JSON.stringify(legacy) + "\n", { mode: 0o600 });
	// An archive-size segment before append forces a rotation without deleting .1.
	const line = JSON.stringify(legacy) + "\n";
	writeFileSync(join(dir, "activity.jsonl"), line.repeat(Math.floor((1024 * 1024) / Buffer.byteLength(line))), {
		mode: 0o600,
	});
	for (let i = 0; i < 4; i++) {
		const call = activity.attempt(person, "roam.session.inspect", "0.6.0");
		call.target({ session, conversation: "1" });
		call.returned("roam.session.inspect", { status: "idle" }, {});
		call.prepared("prepared_ok", 50);
		call.finish();
	}
	assert.ok(readdirSync(dir).includes("activity.jsonl.1"));
	assert.ok(readdirSync(dir).includes("activity.jsonl.000000000001"));
	const first = activity.query({ session, limit: 2 });
	assert.equal(first.activity.length, 2);
	assert.equal(first.more, true);
	assert.equal(first.coverage.oldest, legacy.at);
	const second = activity.query({ session, before: first.next_before, limit: 2 });
	assert.equal(second.activity.length, 2);
	assert.equal(second.more, false);
	assert.notEqual(first.activity[0].call_id, second.activity[0].call_id);
	assert.equal(activity.query({ call_id: first.activity[0].call_id }).activity.length, 1);
	assert.equal(activity.query({ before: "0:0:0" }).cursor_expired, true);
	activity.reject("rate_limited");
	assert.equal(activity.query({ counters: true }).rejected?.[0].rate_limited, 1);
	assert.equal(activity.query().rejected, undefined);
	assert.throws(() => activityQuery({ limit: 501 }));
	assert.throws(() => activityQuery({ command: "secret" }));
});

test("telemetry never changes a returned tool outcome and owner reads project their fixed schema", (t) => {
	const { dir, activity } = fixture(t);
	const call = activity.attempt(person, "roam.shell.exec", "0.6.0");
	const throwing = {
		get timed_out() {
			throw new Error("forbidden diagnostic");
		},
	};
	assert.doesNotThrow(() => call.returned("roam.shell.exec", throwing, {}));
	call.prepared("prepared_ok");
	call.finish();
	const raw = JSON.parse(readFileSync(join(dir, "activity.jsonl"), "utf8"));
	// An older producer may have included fields the current owner query doesn't support.
	writeFileSync(
		join(dir, "activity.jsonl"),
		JSON.stringify({
			...raw,
			arbitrary: "forbidden diagnostic",
			target: { conversation: "2", additional: "forbidden diagnostic" },
		}) + "\n",
	);
	const row = activity.recent()[0];
	assert.equal(row.run, "returned");
	assert.equal(row.target, undefined);
	assert.ok(!JSON.stringify(row).includes("forbidden diagnostic"));
});
