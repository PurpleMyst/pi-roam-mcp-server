import {
	bool,
	compareNames,
	described,
	int,
	type KindName,
	Locate,
	matches,
	mayMake,
	NAME_MAX,
	NO_KIND,
	NOT_ASKED,
	obj,
	opt,
	sessionOf,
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
import { LocationChoiceInputOrNull, ModelChoiceOrNull, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { type Call, checked, nameField, type Tool, ToolError, tool, workspaceId } from "./tools.ts";

const target = {
	document: str<DocumentId>({ min: 1, max: 200 }),
	workspace: opt(
		described(
			workspaceId,
			"Open through this workspace or session, e.g. for inherited access. Defaults to the document's home.",
		),
	),
};

const NO_WORKSPACE = "Workspace unavailable or not permitted.";
const NO_DOCUMENT = "Markdown document unavailable or not permitted.";

// Use Workspace as the signed-in person. The native make checks access again at commit and records the maker.
async function maker(
	ctx: Call["ctx"],
	workspace: WorkspaceId,
	kind: typeof DocumentKind | typeof Project | typeof SessionWorkspace,
) {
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
		name: "roam.session.create",
		destructive: false,
		description:
			"Create a session without starting a turn. Omit choices to inherit. shared=false makes it private. Inspect before sending. Never replay a create.",
		input: obj({
			workspace: workspaceId,
			name: nameField,
			model: opt(described(ModelChoiceOrNull, "From roam.model.list at the parent; null selects no model.")),
			location: opt(
				described(
					LocationChoiceInputOrNull,
					"Existing folder or fresh scratch on a machine; null requests scratch on This device.",
				),
			),
			shared: opt(bool()),
		}),
		async run({ workspace, name, ...input }, { ctx }) {
			const place = await maker(ctx, workspace, SessionWorkspace);
			const made = await checked(
				place.makeWorkspace({ kind: SessionWorkspace.name, name: name.trim(), input }, ctx),
				"Session refused. Check the parent, offered model, machine access and folder.",
			);
			return { session: sessionOf(made.workspace) };
		},
	}),
	tool({
		name: "roam.project.create",
		description:
			"Create a project in an existing folder. Omit machine for This device, model to inherit. private applies to the project. Never replay a create.",
		input: obj({
			workspace: workspaceId,
			name: nameField,
			folder: TypedPath,
			machine: opt(MachineId),
			model: opt(ModelChoiceOrNull),
			private: opt(bool()),
		}),
		destructive: false,
		async run({ workspace, name, ...input }, { ctx }) {
			const place = await maker(ctx, workspace, Project);
			return checked(
				place.makeWorkspace({ kind: Project.name, name: name.trim(), input: input satisfies ProjectInput }, ctx),
				"Project refused. Check the folder, machine access and offered model.",
			);
		},
	}),
	tool({
		name: "roam.thing.list",
		description:
			"List visible things (machines, documents) and permissions here. Use thing ID as document or machine. Page via next_offset.",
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
		name: "roam.document.create",
		description:
			"Create a live Markdown document in a workspace or session. Up to 2 MiB UTF-8. Never replay a create.",
		input: obj({ workspace: workspaceId, name: nameField, markdown: opt(DocumentMarkdown) }),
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
		name: "roam.document.read",
		description:
			"Read live Markdown. Offset and limit count code points. Page via next_offset; edits can shift pages.",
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
		name: "roam.document.edit",
		description: "Edit live Markdown atomically. Each old must match once after prior edits, or nothing changes.",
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
		name: "roam.document.write",
		description:
			"Overwrite a whole Markdown document (≤2 MiB UTF-8). Can lose concurrent edits. Prefer roam.document.edit.",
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
