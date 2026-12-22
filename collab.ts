import {
	bool,
	compareNames,
	described,
	int,
	isChordError,
	type KindName,
	Locate,
	matches,
	mayMake,
	NAME_MAX,
	NO_KIND,
	NOT_ASKED,
	obj,
	opt,
	str,
	ThingPlace,
	ThingsList,
	TypedPath,
	until,
	Workspace,
	type WorkspaceId,
	withTicks,
	wordsOf,
} from "@earendil-works/pi-roam/v1";
import { Project, type ProjectInput } from "@earendil-works/pi-roam/v1/coding";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import {
	DOCUMENT_BYTES_MAX,
	DocumentEdits,
	type DocumentId,
	DocumentKind,
	DocumentMarkdown,
} from "@earendil-works/pi-roam/v1/markdown-documents";
import { type Call, type Tool, ToolError, tool } from "./tools.ts";

const workspaceId = str<WorkspaceId>({ min: 1, max: 200 });
const name = str({ min: 1, max: NAME_MAX, pattern: "\\S" });
const target = {
	document: str<DocumentId>({ min: 1, max: 200 }),
	workspace: opt(
		described(
			workspaceId,
			"Open through this workspace or session, e.g. for inherited access. Defaults to the document's home.",
		),
	),
};

// A native refusal can quote private text, machine errors or other data. Send only our own explanation.
async function checked<T>(call: Promise<T>, refusal: string): Promise<T> {
	try {
		return await call;
	} catch (error) {
		if (
			isChordError(error, "forbidden") ||
			isChordError(error, "gone") ||
			(isChordError(error, "invalid") && error.reason === "args")
		)
			throw new ToolError(refusal);
		throw error;
	}
}

const NO_WORKSPACE = "Workspace unavailable or not permitted.";
const NO_DOCUMENT = "Markdown document unavailable or not permitted.";

// Use Workspace as the signed-in person. The native make checks access again at commit and records the maker.
async function maker(ctx: Call["ctx"], workspace: WorkspaceId, kind: typeof DocumentKind | typeof Project) {
	const place = withTicks(await checked(ctx.get(Workspace, { workspace }), NO_WORKSPACE), "make");
	if (!place?.makes || !mayMake(place.makes.value, kind)) {
		throw new ToolError("Cannot create this kind here. Check the workspace, Editor access and enabled plugins.");
	}
	return place;
}

async function openDocument<T extends "read" | "write">(
	ctx: Call["ctx"],
	{ document: thing, workspace }: { document: DocumentId; workspace?: WorkspaceId },
	tick: T,
) {
	const at = workspace ?? (await checked(ctx.get(ThingPlace, { thing }), NO_DOCUMENT)).workspace.value;
	if (!at) throw new ToolError(NO_DOCUMENT);
	// Never wait on an unserved contract if the document plugin is disabled.
	const where = (await checked(ctx.get(Locate, { ...NOT_ASKED, workspace: at, thing }), NO_DOCUMENT)).located.value;
	if (
		where.kind !== "ready" ||
		(where.placement !== "here" && where.placement !== "above") ||
		where.row.kind !== DocumentKind.name ||
		!where.row.available ||
		!where.row.letIn
	)
		throw new ToolError(NO_DOCUMENT);
	const document = withTicks(
		await checked(ctx.get(DocumentKind.contract, { workspace: at, thing }), NO_DOCUMENT),
		tick,
	);
	if (!document) throw new ToolError(NO_DOCUMENT);
	return document;
}

// Count Unicode code points without allocating an array for the whole live text.
function documentPage(text: string, offset: number, limit: number) {
	let start = 0;
	let end = 0;
	let index = 0;
	for (const point of text) {
		if (index === offset + limit) return { markdown: text.slice(start, end), next_offset: index };
		end += point.length;
		if (index < offset) start = end;
		index++;
	}
	return { markdown: text.slice(start) };
}

export const collabTools: Tool[] = [
	tool({
		name: "roam_create_project",
		description:
			"Create a Coding project under workspace using an existing absolute folder. Defaults to This device and inherits the default model. Returns the new workspace ID for roam_create.",
		input: obj({ workspace: workspaceId, name, folder: TypedPath, machine: opt(MachineId) }),
		destructive: false,
		async run({ workspace, name, ...input }, { ctx }) {
			const place = await maker(ctx, workspace, Project);
			return checked(
				place.makeWorkspace({ kind: Project.name, name: name.trim(), input: input satisfies ProjectInput }, ctx),
				"Project refused. Check the folder, machine access and default model.",
			);
		},
	}),
	tool({
		name: "roam_things",
		description:
			"List things in a workspace or session by name. Each row gives the home workspace and permissions (ticks) here. Use its thing ID as document or machine. Pass next_offset as offset to continue.",
		input: obj({
			workspace: workspaceId,
			kind: opt(
				described(
					str<KindName>({ min: 1, max: 200 }),
					"Kind or interface, e.g. pi.markdown-documents.document or pi.environments.machine.",
				),
			),
			inherited: opt(described(bool(), "Include things visible here from ancestors (default false).")),
			query: opt(described(str({ max: NAME_MAX }), "Match words by prefix, ignoring case and accents.")),
			offset: opt(int({ min: 0, max: Number.MAX_SAFE_INTEGER })),
			limit: opt(described(int({ min: 1, max: 100 }), "Maximum results (default 25).")),
		}),
		readOnly: true,
		async run({ workspace, kind = NO_KIND, inherited, query = "", offset = 0, limit = 25 }, { ctx }) {
			const list = await checked(
				ctx.get(ThingsList, { workspace, kind, from: inherited ? "" : "here" }),
				NO_WORKSPACE,
			);
			const { rows } = await until(list.list, () => true, ctx);
			const words = wordsOf(query);
			const visible = rows.filter((row) => row.letIn && row.available && !row.hidden && matches(row.name, words));
			visible.sort(compareNames);
			const end = offset + limit;
			const things = visible.slice(offset, end).map(({ thing, kind, name, from, ticks }) => ({
				thing,
				kind,
				name,
				workspace: from ?? workspace,
				ticks,
			}));
			return { things, total: visible.length, ...(end < visible.length ? { next_offset: end } : {}) };
		},
	}),
	tool({
		name: "roam_create_document",
		description:
			"Create a shared Markdown document in a workspace or session (pass its ID as workspace). Returns document. The document may contain up to 2 MiB of UTF-8.",
		input: obj({ workspace: workspaceId, name, markdown: opt(DocumentMarkdown) }),
		destructive: false,
		async run({ workspace, name, markdown = "" }, { ctx }) {
			const place = await maker(ctx, workspace, DocumentKind);
			const { thing } = await checked(
				place.makeThing({ kind: DocumentKind.name, name: name.trim(), input: { markdown } }, ctx),
				"Document creation refused. Check access, name and document size (2 MiB UTF-8).",
			);
			return { document: thing };
		},
	}),
	tool({
		name: "roam_read_document",
		description:
			"Read live Markdown. Offset (zero-based) and limit (default 8000) count Unicode code points. Pass next_offset as offset to continue. People may edit between reads.",
		input: obj({
			...target,
			offset: opt(int({ min: 0, max: DOCUMENT_BYTES_MAX })),
			limit: opt(int({ min: 1, max: 32000 })),
		}),
		readOnly: true,
		async run({ offset = 0, limit = 8000, ...at }, { ctx }) {
			const document = await openDocument(ctx, at, "read");
			const { markdown } = await document.readText({}, ctx);
			return documentPage(markdown, offset, limit);
		},
	}),
	tool({
		name: "roam_edit_document",
		description:
			"Edit live Markdown with ordered exact replacements. Each old must match exactly once after preceding edits or nothing changes. Prefer this over overwriting collaborators' work.",
		input: obj({ ...target, edits: DocumentEdits }),
		destructive: true,
		async run({ edits, ...at }, { ctx }) {
			const document = await openDocument(ctx, at, "write");
			await checked(
				document.edit({ edits }, ctx),
				"Edit refused. Read again, match each old text exactly once and keep the result within 2 MiB UTF-8.",
			);
			return { document: at.document };
		},
	}),
	tool({
		name: "roam_write_document",
		description:
			"Replace the entire Markdown document (2 MiB UTF-8 max). This can overwrite other people's changes. Read all pages first or use roam_edit_document for targeted changes.",
		input: obj({ ...target, markdown: DocumentMarkdown }),
		destructive: true,
		async run({ markdown, ...at }, { ctx }) {
			const document = await openDocument(ctx, at, "write");
			await checked(
				document.writeText({ markdown }, ctx),
				"Write refused. Check access and document size (2 MiB UTF-8).",
			);
			return { document: at.document };
		},
	}),
];
