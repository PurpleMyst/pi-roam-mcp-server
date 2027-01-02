// Work at the main conversation's location, as the person. No worker, terminal IDs or fallback to the server's shell.
import { createHash } from "node:crypto";
import {
	bool,
	type Context,
	described,
	editor,
	int,
	isChordError,
	lit,
	obj,
	opt,
	pathParts,
	pathSegments,
	RolePlaces,
	reaches,
	resolvedPath,
	type SessionId,
	str,
	until,
	uuidv7,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { FILES_PAGE, FILES_TEXT_MAX, Files, FolderListing } from "@earendil-works/pi-roam/v1/files";
import { LocationInput } from "@earendil-works/pi-roam/v1/harness";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	MachineConnections,
	machineAnswer,
	machineAvailable,
	reachMachine,
} from "@earendil-works/pi-roam/v1/server/environments";
import { arrival, publicBase } from "./links.ts";
import { openSession, sessionChoices } from "./sessions.ts";
import { type Call, checked, sessionId, type Tool, ToolError, textPage, tool } from "./tools.ts";

const filePath = described(
	str({ min: 1, max: 4096, pattern: "^[^\\x00]+$" }),
	"Relative to the main conversation's folder or absolute on its machine. No shell expansion.",
);
const OUTPUT_BYTES = 16_384;
const ENTRY_LIMIT = 10_000;

async function current({ ctx, who, audit }: Call, session: SessionId, expected?: LocationInput) {
	const principal = ctx.principal;
	if (principal?.kind !== "person" || principal.person !== who.person)
		throw new ToolError("A signed-in person is required.");
	const opened = await openSession(ctx, session);
	if (!opened) throw new ToolError("Session unavailable. Check your access with roam.session.list.", "unavailable");
	audit?.target({ session, conversation: opened.main });
	const { location } = await sessionChoices(ctx, opened);
	if (!location) throw new ToolError("This session has no working location. Choose a machine and folder in Roam.");
	if (expected && (expected.machine !== location.machine || expected.folder !== location.folder))
		throw new ToolError(
			"Working location changed. Check roam.session.inspect before proceeding.",
			"location_changed",
		);
	return { location, principal };
}

// MachineConnections is a shared transport, not an authorization. Machine Use can come from Global even
// for a session's Viewer. Require Editor in this session too, before connecting and once connected.
async function execute(call: Call, session: SessionId, command: string, seconds: number, expected?: LocationInput) {
	if (!command.trim()) throw new ToolError("Provide a non-blank command.");
	const { ctx, runtime } = call;
	const { location, principal } = await current(call, session, expected);
	const { machine, folder } = location;
	const things = await ctx.get(Things, {});
	const roles = await ctx.get(RolePlaces, { under: session, kind: "", containers: false, makes: "", activity: false });
	const connecting = withAbortSignal(AbortSignal.timeout(10_000), ctx);
	async function requireUse() {
		const { rows } = await until(roles.list, () => true, connecting);
		const here = rows.find((row) => row.workspace === session);
		const answer = await machineAnswer(things, session, machine, principal, connecting);
		if (!here || !reaches(here.role, editor) || !machineAvailable(principal, answer))
			throw new ToolError("Running commands requires Editor in the session and Use on its machine.");
	}
	await requireUse();
	const keep = await runtime.host.registry(MachineConnections, connecting);
	const host = await reachMachine(things, keep.value, session, machine, connecting).catch(() => undefined);
	if (!host) throw new ToolError("Cannot connect to the session's machine. Check its status in Roam.");
	// Slow connection: a move while we waited must not run a command at the previous location.
	await current(call, session, location);
	await requireUse();
	call.audit?.target({ session, machine });

	let tail = Buffer.alloc(0);
	let dropped = 0;
	const ran = await host.env.exec(
		command,
		{
			cwd: folder,
			timeout: seconds,
			// Don't inherit e.g. credentials from the server process. Use is still full machine access, not a sandbox.
			inheritEnv: false,
			env: { HOME: host.home },
			// A daemon can discard old output before transmitting. Local environments may deliver every byte.
			window: { maxBytes: OUTPUT_BYTES, maxLines: OUTPUT_BYTES, minIntervalMs: 100, bytesPerSecond: 128 * 1024 },
			onOutput(text, _context, { skipped }) {
				const bytes = Buffer.concat([tail, Buffer.from(text)]);
				const cut = Math.max(0, bytes.length - OUTPUT_BYTES);
				dropped += cut + (skipped?.bytes ?? 0);
				tail = bytes.subarray(cut);
			},
		},
		ctx,
	);
	if (!ran.ok && ran.error.code !== "timeout")
		throw new ToolError(
			"Command failed to run or was interrupted. Verify the machine and any side effects before retrying.",
			"unknown",
		);
	// A byte window may start inside a UTF-8 character.
	let start = 0;
	while ((tail[start] & 0xc0) === 0x80) start++;
	return {
		session,
		location,
		exit_code: ran.ok ? ran.value.exitCode : null,
		timed_out: !ran.ok,
		output: tail.toString("utf8", start),
		omitted_bytes: dropped + start,
	};
}

// Pass paths to Files, not to the shell. Its admission and per-use realpath checks enforce Read vs Use,
// including links out of the place's folders. Never forward a raw machine error or a resolved forbidden path.
async function atPath<T>(
	call: Call,
	session: SessionId,
	path: string,
	read: (file: { machine: LocationInput["machine"]; folder: string; path: string; context: Context }) => Promise<T>,
	expected?: LocationInput,
) {
	const {
		location: { machine, folder },
	} = await current(call, session, expected);
	const full = resolvedPath(folder, path);
	if (!full || full.length > 4096 || pathParts(full)?.rules.system !== pathParts(folder)?.rules.system)
		throw new ToolError("Invalid path for this machine.");
	const context = withAbortSignal(AbortSignal.timeout(15_000), call.ctx);
	try {
		const result = await read({ machine, folder, path: full, context });
		call.audit?.target({ session, machine });
		call.audit?.correlate("file", full);
		return result;
	} catch (error) {
		if (
			isChordError(error, "forbidden") ||
			isChordError(error, "gone") ||
			isChordError(error, "invalid") ||
			context.abortSignal?.aborted
		)
			throw new ToolError("Path unavailable. Check the path, machine and file permissions in Roam.", "unavailable");
		throw error;
	}
}

export const workshopTools: Tool[] = [
	tool({
		name: "roam.shell.exec",
		openWorld: true,
		destructive: true,
		description:
			"Unsandboxed in main’s folder as machine user. Editor + machine Use. Minimal PATH; use absolute tool paths. Check exit_code, timed_out; last 16 KiB. Never auto-retry.",
		input: obj({
			session: sessionId,
			command: str({ min: 1, max: 32768, pattern: "^[^\\x00]+$" }),
			timeout_seconds: opt(described(int({ min: 1, max: 45 }), "Default 15 seconds.")),
			expected_location: opt(
				described(
					LocationInput,
					"Optional guard: pass location from roam.session.inspect to refuse a different machine or working folder.",
				),
			),
		}),
		run: ({ session, command, timeout_seconds = 15, expected_location }, call) =>
			checked(
				execute(call, session, command, timeout_seconds, expected_location),
				"Command unavailable. Check session Editor, machine Use and any side effects before retrying.",
			),
	}),
	tool({
		name: "roam.file.list",
		openWorld: true,
		readOnly: true,
		description:
			"List files in a folder (default main’s). Folders first; page via next_offset up to 10,000 entries. Machine Use can reach outside the project.",
		input: obj({
			session: sessionId,
			path: opt(filePath),
			hidden: opt(bool()),
			offset: opt(int({ min: 0, max: ENTRY_LIMIT - 1 })),
			limit: opt(described(int({ min: 1, max: 100 }), "Entries per page (default 50).")),
		}),
		async run({ session, path = ".", hidden = false, offset = 0, limit = 50 }, call) {
			const { ctx } = call;
			return atPath(call, session, path, async ({ machine, path, context }) => {
				const at = { workspace: session, machine };
				const folder = await (await ctx.get(Files, at)).folder({ path }, context);
				const listing = await ctx.get(FolderListing, {
					...at,
					path: folder,
					folders: false,
					hidden,
					screen: uuidv7(),
				});
				const watch = await listing.entries.watch(context);
				try {
					// A Files pane can keep this folder's shared rows alive across shell edits.
					await listing.refresh({}, context);
					const status = await until(listing.status, (s) => s.kind !== "reading", context);
					if (status.kind !== "read") throw new ToolError("Cannot read this folder in Roam Files.");
					const end = Math.min(ENTRY_LIMIT, offset + limit);
					for (let n = FILES_PAGE; n < end && listing.entries.value.moreAfter; n += FILES_PAGE)
						await listing.more({}, context);
					const entries = listing.entries.value.rows
						.slice(offset, end)
						.map(({ name, kind, size }) => ({ name, kind, size }));
					return {
						session,
						machine,
						folder,
						...arrival(
							await publicBase(ctx),
							session,
							["-", "~side", "pi.files.pane", machine, ...pathSegments(folder)],
							true,
						),
						entries,
						total: status.count,
						...(end < Math.min(ENTRY_LIMIT, status.count) ? { next_offset: end } : {}),
						truncated: status.count > ENTRY_LIMIT,
					};
				} finally {
					await watch.stop();
				}
			});
		},
	}),
	tool({
		name: "roam.file.search",
		openWorld: true,
		readOnly: true,
		description:
			"Search file and folder paths (not contents) below path, default working folder. Up to 20 ranked relative paths. Results can be partial.",
		input: obj({
			session: sessionId,
			path: opt(filePath),
			query: str({ min: 1, max: 200, pattern: "\\S" }),
			only: opt(lit("folders")),
		}),
		async run({ session, path = ".", query, only }, call) {
			return atPath(call, session, path, async ({ machine, path: folder, context }) => {
				const files = await call.ctx.get(Files, { workspace: session, machine });
				const found = await files.search({ folder, query, ...(only ? { only } : {}) }, context);
				return {
					...arrival(
						await publicBase(call.ctx),
						session,
						["-", "~side", "pi.files.pane", machine, ...pathSegments(folder)],
						true,
					),
					session,
					machine,
					folder,
					files: found.files,
					partial: found.partial,
				};
			});
		},
	}),
	tool({
		name: "roam.file.inspect",
		openWorld: true,
		readOnly: true,
		description:
			"Inspect file or folder metadata and open its native Files viewer, including binaries and large files. No content or signed download link. Machine Read is scoped; Use can reach outside the project.",
		input: obj({
			session: sessionId,
			path: filePath,
			expected_location: opt(LocationInput),
		}),
		async run({ session, path, expected_location }, call) {
			return atPath(
				call,
				session,
				path,
				async ({ machine, folder, path, context }) => {
					const files = await call.ctx.get(Files, { workspace: session, machine });
					const entry = await files.info({ path }, context);
					return {
						session,
						machine,
						folder,
						...entry,
						...arrival(
							await publicBase(call.ctx),
							session,
							[
								"-",
								"~side",
								entry.kind === "directory" ? "pi.files.pane" : "pi.files.file",
								machine,
								...pathSegments(entry.path),
							],
							true,
						),
					};
				},
				expected_location,
			);
		},
	}),
	tool({
		name: "roam.file.read",
		openWorld: true,
		readOnly: true,
		description:
			"Read a UTF-8 file ≤1 MiB. Offset and limit count code points. Page via next_offset and expected_revision to reject edits between pages. Machine Use can reach outside the project.",
		input: obj({
			session: sessionId,
			path: filePath,
			offset: opt(int({ min: 0, max: FILES_TEXT_MAX })),
			limit: opt(described(int({ min: 1, max: 16384 }), "Characters per page (default 8,192).")),
			expected_revision: opt(
				described(
					str({ min: 64, max: 64, pattern: "^[0-9a-f]{64}$" }),
					"Pass revision from the first page to refuse a changed file.",
				),
			),
			expected_location: opt(LocationInput),
		}),
		async run({ session, path, offset = 0, limit = 8192, expected_revision, expected_location }, call) {
			return atPath(
				call,
				session,
				path,
				async ({ machine, folder, path, context }) => {
					const files = await call.ctx.get(Files, { workspace: session, machine });
					const file = await files.read({ path }, context);
					if (file.kind !== "text")
						throw new ToolError(
							"This file is not UTF-8 text or exceeds the 1 MiB Files preview limit. Use roam.file.inspect for metadata.",
						);
					const revision = createHash("sha256").update(file.text, "utf8").digest("hex");
					if (expected_revision !== undefined && expected_revision !== revision)
						throw new ToolError("File changed between pages. Restart at offset 0 without expected_revision.");
					return {
						...arrival(
							await publicBase(call.ctx),
							session,
							["-", "~side", "pi.files.file", machine, ...pathSegments(path)],
							true,
						),
						session,
						machine,
						folder,
						path,
						offset,
						revision,
						size: file.size,
						...textPage(file.text, offset, limit),
					};
				},
				expected_location,
			);
		},
	}),
];
