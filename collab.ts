import {
	bool,
	compareNames,
	described,
	idOf,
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
	withAbortSignal,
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
import {
	LocationChoiceInputOrNull,
	ModelChoiceOrNull,
	SessionDefaultsKind,
	SessionWorkspace,
} from "@earendil-works/pi-roam/v1/sessions";
import { arrival, codingWorkspace, publicBase, thingLink, unavailable } from "./links.ts";
import { displayName, openSession } from "./sessions.ts";
import { type Call, checked, nameField, type Tool, ToolError, textPage, tool, workspaceId } from "./tools.ts";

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
export async function maker(ctx: Call["ctx"], workspace: WorkspaceId, kind: { name: KindName }) {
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
	return { document, via: at };
}

// Match Roam's caller-visible picker, not the privileged server-side make path.
// Projects always have fixed local defaults. If hidden, never substitute an ancestor.
async function defaultsHere(ctx: Call["ctx"], workspace: WorkspaceId, kind: KindName) {
	const from = kind === Project.name ? "here" : "";
	const list = await ctx.get(ThingsList, { workspace, kind: SessionDefaultsKind.name, from });
	const { rows } = await until(list.list, () => true, ctx);
	const row = rows.findLast((candidate) => !candidate.hidden);
	if (!row?.available || !row.letIn || !row.ticks.includes("read")) return null;
	const thing = idOf(SessionDefaultsKind, row);
	if (!thing) return null;
	const held = withTicks(await ctx.get(SessionDefaultsKind.contract, { workspace, thing }), "read");
	if (!held) return null;
	const { model, location, shared } = held.defaults.value;
	return { workspace: row.from ?? workspace, model, location, shared };
}

async function inspect(ctx: Call["ctx"], workspace: WorkspaceId) {
	const base = await publicBase(ctx);
	const here = await ctx.get(Workspace, { workspace });
	const { info, granted } = here;
	if (!info.value.present) throw new ToolError(NO_WORKSPACE);
	const defaults =
		info.value.kind === SessionWorkspace.name ? undefined : await defaultsHere(ctx, workspace, info.value.kind);
	if (here.state.value.kind !== "live" || !info.value.present) throw new ToolError(NO_WORKSPACE);
	const { kind, parent, private: personal } = info.value;
	return {
		workspace,
		...arrival(base, workspace, [], kind === SessionWorkspace.name),
		name: displayName(info.value),
		kind,
		parent,
		private: personal,
		makes: here.makes?.value ?? [],
		can: {
			rename: granted.has("rename"),
			move: granted.has("move"),
			share: granted.has("share"),
			make: granted.has("make"),
			request: granted.has("request"),
		},
		defaults,
	};
}

const modelField = described(
	ModelChoiceOrNull,
	"From roam.model.list: {provider, model, thinking}; thinking required. null = no model.",
);
const markdownField = described(DocumentMarkdown, "Live Markdown, ≤2 MiB UTF-8.");

export const collabTools = (catalog: () => readonly Tool[]): Tool[] => [
	tool({
		name: "roam.workspace.inspect",
		description: "Inspect workspace, parent, privacy, allowed kinds, ticks and readable session defaults. No worker.",
		input: obj({ workspace: workspaceId }),
		readOnly: true,
		run: ({ workspace }, { ctx }) => checked(inspect(ctx, workspace), NO_WORKSPACE),
	}),
	tool({
		name: "roam.session.create",
		openWorld: true,
		destructive: false,
		description:
			"Create without a turn; omit settings to inherit. shared=false makes private. Returns session and main conversation (null: inspect). Never replay.",
		input: obj({
			workspace: workspaceId,
			name: nameField,
			model: opt(modelField),
			location: opt(
				described(
					LocationChoiceInputOrNull,
					"{kind:'folder', location:{machine, folder}} or {kind:'scratch', machine}. null = scratch on This device.",
				),
			),
			shared: opt(bool()),
		}),
		async run({ workspace, name, ...input }, { ctx, runtime, audit }) {
			const place = await maker(ctx, workspace, SessionWorkspace);
			const made = await checked(
				place.makeWorkspace({ kind: SessionWorkspace.name, name: name.trim(), input }, ctx),
				"Session refused. Check the parent, offered model, machine access and folder.",
			);
			const session = sessionOf(made.workspace);
			audit?.target({ session, workspace });
			// Creation has committed. An optional read may not turn a success into an apparent failure.
			const conversation = await runtime.host
				.root(
					async (root) => (await openSession(root, session))?.main ?? null,
					withAbortSignal(AbortSignal.timeout(300), ctx),
					{ principal: ctx.principal },
				)
				.catch(() => null);
			if (conversation) audit?.target({ session, conversation });
			return {
				session,
				conversation,
				...(conversation ? arrival(await publicBase(ctx), session, [], true) : unavailable("read_unverified")),
			};
		},
	}),
	tool({
		name: "roam.project.create",
		openWorld: true,
		description:
			"Create a project in an existing folder. Omit machine for This device, model to inherit. private applies to the project. Never replay a create.",
		input: obj({
			workspace: workspaceId,
			name: nameField,
			folder: described(TypedPath, "Existing absolute folder on the selected machine."),
			machine: opt(described(MachineId, "Machine thing ID; use roam.thing.list with inherited:true.")),
			model: opt(modelField),
			private: opt(bool()),
		}),
		destructive: false,
		async run({ workspace, name, ...input }, { ctx, audit }) {
			const place = await maker(ctx, workspace, Project);
			const made = await checked(
				place.makeWorkspace({ kind: Project.name, name: name.trim(), input: input satisfies ProjectInput }, ctx),
				"Project refused. Check the folder, machine access and offered model.",
			);
			audit?.target({ workspace: made.workspace });
			return { ...made, ...arrival(await publicBase(ctx), made.workspace) };
		},
	}),
	tool({
		name: "roam.thing.list",
		description:
			"List visible things and permissions. Set inherited:true for ancestor machines/documents. Use thing ID as machine or document.",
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
			const base = await publicBase(ctx);
			const list = await checked(
				ctx.get(ThingsList, { workspace, kind, from: inherited ? "" : "here" }),
				NO_WORKSPACE,
			);
			const { rows } = await checked(
				until(list.list, () => true, ctx),
				NO_WORKSPACE,
			);
			const words = wordsOf(query);
			const visible = rows.filter((row) => row.letIn && row.available && !row.hidden && matches(row.name, words));
			visible.sort(compareNames);
			const end = offset + limit;
			const tools = catalog();
			const coding = await codingWorkspace(ctx, workspace);
			const things = visible.slice(offset, end).map((row) => {
				const { thing, kind, name, from, ticks } = row;
				return {
					...thingLink(base, workspace, row, tools, coding),
					thing,
					kind,
					name,
					workspace: from ?? workspace,
					ticks,
				};
			});
			return { things, total: visible.length, ...(end < visible.length ? { next_offset: end } : {}) };
		},
	}),
	tool({
		name: "roam.document.create",
		target: { kind: DocumentKind, mainView: "document" },
		description:
			"Create a live Markdown document in a workspace or session. Up to 2 MiB UTF-8. Never replay a create.",
		input: obj({ workspace: workspaceId, name: nameField, markdown: opt(markdownField) }),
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
		target: { kind: DocumentKind, tick: "read", mainView: "document" },
		description:
			"Read live Markdown. Offset and limit count code points. Page via next_offset; edits can shift pages.",
		input: obj({
			...target,
			offset: opt(int({ min: 0, max: DOCUMENT_BYTES_MAX })),
			limit: opt(int({ min: 1, max: 32000 })),
		}),
		readOnly: true,
		async run({ offset = 0, limit = 8000, ...at }, { ctx }) {
			const { document, via } = await openDocument(ctx, at, "read");
			const { markdown } = await checked(document.readText({}, ctx), NO_DOCUMENT);
			const { text, ...page } = textPage(markdown, offset, limit);
			return { via, markdown: text, ...page };
		},
	}),
	tool({
		name: "roam.document.edit",
		target: { kind: DocumentKind, tick: "write" },
		description: "Edit live Markdown atomically. Each old must match once after prior edits, or nothing changes.",
		input: obj({ ...target, edits: described(DocumentEdits, "1–100 ordered {old, new} exact text replacements.") }),
		destructive: true,
		async run({ edits, ...at }, { ctx }) {
			const { document } = await openDocument(ctx, at, "write");
			await checked(
				document.edit({ edits }, ctx),
				"Edit refused. Read again, match each old text exactly once and keep the result within 2 MiB UTF-8.",
			);
			return { document: at.document };
		},
	}),
	tool({
		name: "roam.document.write",
		target: { kind: DocumentKind, tick: "write" },
		description:
			"Overwrite a whole Markdown document (≤2 MiB UTF-8). Can lose concurrent edits. Prefer roam.document.edit.",
		input: obj({ ...target, markdown: markdownField }),
		destructive: true,
		async run({ markdown, ...at }, { ctx }) {
			const { document } = await openDocument(ctx, at, "write");
			await checked(
				document.writeText({ markdown }, ctx),
				"Write refused. Check access and document size (2 MiB UTF-8).",
			);
			return { document: at.document };
		},
	}),
];
