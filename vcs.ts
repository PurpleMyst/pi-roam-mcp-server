// Vcs serves the session review without a worker. Only repository views touch main's machine.
import {
	bool,
	described,
	int,
	isChordError,
	isFullPath,
	obj,
	oneOf,
	opt,
	type Static,
	Workspace,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { COMMENT_MAX, type Comment, RepoPath, RevisionId, Vcs } from "@earendil-works/pi-roam/v1/vcs";
import { openSession, sessionChoices } from "./sessions.ts";
import { checked, sessionId, type Tool, ToolError, textPage, tool } from "./tools.ts";

const rangeField = obj({
	from: described(RevisionId, "Oldest included revision ID, not its parent."),
	to: described(RevisionId, "Newest included revision ID. Use the same ID twice for a single revision."),
});

// Keep MCP's top-level object with named fields. Check view-specific combinations before opening anything.
const input = obj({
	session: sessionId,
	view: described(
		oneOf("stack", "files", "patch", "comments"),
		"Stack → files → patch, or published comments across the session.",
	),
	range: opt(
		described(rangeField, "Required for files and patch only. Copy stack's range or choose two revision IDs."),
	),
	folder: opt(described(RepoPath, "Files only: expand a grouped folder using its repository-relative path.")),
	path: opt(described(RepoPath, "Patch only, required: repository-relative path from files.")),
	previous: opt(described(RepoPath, "Patch only: copy previous from files for a rename or copy.")),
	full: opt(described(bool(), "Patch only: include all context instead of three lines.")),
	offset: opt(
		described(
			int({ min: 0, max: Number.MAX_SAFE_INTEGER }),
			"Pass next_offset with the same arguments; each page reads afresh.",
		),
	),
	limit: opt(
		described(
			int({ min: 1, max: 16384 }),
			"Rows (default 25, max 50), or patch code points (default 8192, max 16384).",
		),
	),
});

function diffSelection({ view, range, folder, path, previous, full, limit }: Static<typeof input>) {
	if (view !== "patch" && (path !== undefined || previous !== undefined || full !== undefined))
		throw new ToolError("Only patch accepts path, previous or full.");
	if (view !== "files" && folder !== undefined) throw new ToolError("Only files accepts folder.");
	if (view !== "patch" && limit !== undefined && limit > 50) throw new ToolError("Request at most 50 rows per page.");
	if (view === "comments" || view === "stack") {
		if (range) throw new ToolError("Only files and patch accept range.");
		return undefined;
	}
	if (!range) throw new ToolError("Supply the inclusive range from stack.");
	for (const value of [folder, path, previous]) {
		if (
			value &&
			(isFullPath(value) ||
				value.includes("\0") ||
				value.split(/[\\/]/).some((step) => !step || step === "." || step === ".."))
		)
			throw new ToolError("Use a repository-relative path from files.");
	}
	if (view === "files") return { view, range, folder };
	if (!path) throw new ToolError("Patch requires a path from files.");
	return { view, range, path, previous, full: full ?? false };
}

// One long comment or rename can dwarf a usual page. Always make progress by returning at least one row.
function page<T>(total: number, offset: number, limit: number, read: (index: number) => T) {
	const items: T[] = [];
	let bytes = 0;
	for (let i = offset; i < total && items.length < limit; i++) {
		const item = read(i);
		bytes += Buffer.byteLength(JSON.stringify(item));
		if (bytes > 24 * 1024 && items.length) break;
		items.push(item);
	}
	const end = offset + items.length;
	return { items, total, ...(end < total ? { next_offset: end } : {}) };
}

function published({ comment, parent, state, author, authorName, at, body, anchor }: Comment) {
	// Native anchors can quote 50 lines of 4000 characters each, including on every reply.
	const quote = textPage(anchor.quote.join("\n"), 0, 2048);
	const message = textPage(body, 0, COMMENT_MAX);
	return {
		comment,
		thread: parent || undefined,
		state,
		author,
		author_name: authorName,
		at,
		body: message.text,
		body_cut: message.next_offset !== undefined,
		path: anchor.path,
		side: anchor.side,
		line: anchor.line,
		end_line: anchor.endLine,
		range: anchor.range,
		quote: quote.text,
		quote_cut: quote.next_offset !== undefined,
	};
}

export const vcsTools: Tool[] = [
	tool({
		name: "roam.vcs.read",
		readOnly: true,
		openWorld: true,
		description:
			"Read changes at the main conversation’s location or open and resolved session comments. No worker wake. Follow next_offset; cut means Roam omitted data.",
		input,
		async run(args, { ctx, who }) {
			const selected = diffSelection(args);
			const { session, view, offset = 0, limit = view === "patch" ? 8192 : 25 } = args;
			if (ctx.principal?.kind !== "person" || ctx.principal.person !== who.person)
				throw new ToolError("A signed-in person is required.");
			const refusal = "Review unavailable. Check your session access in Roam.";
			const review = await checked(ctx.get(Vcs, { session }), refusal);
			const result = { session, view };
			if (view === "comments") {
				// Vcs.list alone accepts any present workspace. Check the kind, not transcript access.
				const { info } = await checked(ctx.get(Workspace, { workspace: session }), refusal);
				if (!info.value.present || info.value.kind !== SessionWorkspace.name) throw new ToolError(refusal);
				// Exclude drafts before counting or paging; no machine or location needed.
				const rows = (await checked(review.list({}, ctx), refusal)).filter(
					(row) => row.state === "open" || row.state === "resolved",
				);
				const { items: comments, ...paging } = page(rows.length, offset, limit, (i) => published(rows[i]));
				return { ...result, comments, ...paging };
			}
			const opened = await checked(openSession(ctx, session), refusal);
			if (!opened) throw new ToolError(refusal);
			const { location: at } = await checked(sessionChoices(ctx, opened), refusal);
			if (!at) throw new ToolError("Main has no working folder. Check roam.session.inspect.");
			// Native Vcs checks machine Use, or Read with both folder and repository root inside the place.
			const context = withAbortSignal(AbortSignal.timeout(30_000), ctx);
			try {
				if (!selected) {
					const read = await review.stack({ at }, context);
					if (read.kind === "none") return { ...result, kind: read.kind };
					const { backend, root, branch, base, revisions, cut } = read.stack;
					const { items, ...info } = page(revisions.length, offset, limit, (i) => revisions[i]);
					const from = revisions.at(-1)?.revision;
					return {
						...result,
						kind: read.kind,
						backend,
						root,
						branch,
						base,
						cut,
						range: from ? { from, to: revisions[0].revision } : null,
						revisions: items,
						...info,
					};
				}
				if (selected.view === "files") {
					const { range, folder } = selected;
					const { files, folders, cut } = await review.files({ at, range, folder }, context);
					const rows = [...files, ...folders];
					const { items, ...info } = page(rows.length, offset, limit, (i) => rows[i]);
					return {
						...result,
						range,
						folder,
						cut,
						...info,
						files: items.filter((entry) => "status" in entry),
						folders: items.filter((entry) => "files" in entry),
					};
				}
				const { range, path, previous, full } = selected;
				const patch = await review.patch({ at, range, path, previous, full }, context);
				return { ...result, range, path, previous, full, cut: patch.cut, ...textPage(patch.text, offset, limit) };
			} catch (error) {
				if (context.abortSignal?.aborted)
					throw new ToolError("Repository read timed out. Check the machine in Roam.");
				if (isChordError(error, "forbidden") || isChordError(error, "gone"))
					throw new ToolError(
						"Check session and machine access. Read requires the repository root inside the session's folders; otherwise Use is required.",
					);
				if (isChordError(error, "invalid")) {
					const hint = view === "stack" ? "" : " Refresh stack and verify range and paths.";
					throw new ToolError(
						`Cannot read the repository. Check the folder, machine and VCS backend in Roam.${hint}`,
					);
				}
				throw error;
			}
		},
	}),
];
