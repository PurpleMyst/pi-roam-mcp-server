// Resolve places as the authenticated person. Archive, restore and move through the live parent.
import {
	ArchivedList,
	ArchivedPlace,
	described,
	int,
	MovePreview,
	type MoveReport,
	obj,
	opt,
	type Static,
	until,
	uuidv7,
	Workspace,
	type WorkspaceId,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { type Call, checked, type Tool, ToolError, tool, workspaceId } from "./tools.ts";

const child = {
	workspace: described(workspaceId, "Workspace or session ID."),
	expected_parent: described(workspaceId, "Current direct parent ID, including the actual ID for Global."),
};
const target = obj(child);
const moving = obj({ ...child, to: described(workspaceId, "Destination workspace ID outside the subtree.") });
const pageSize = 50;
const windowLimit = 5000;
const reportLimit = 50;

const unavailable = "Workspace unavailable. Recheck access, parent and current state before retrying.";

async function archivedPage(ctx: Call["ctx"], workspace: WorkspaceId, after: number) {
	// Each call grows its own live window. ArchivedList itself admits present and inert scopes.
	const list = await ctx.get(ArchivedList, { workspace, screen: uuidv7() });
	const end = Math.min(after + pageSize, windowLimit);
	// A concurrent restore can make more() a no-op. Bound the whole live window, not each page.
	const deadline = AbortSignal.timeout(10_000);
	const reading = withAbortSignal(deadline, ctx);
	const followed = await list.list.watch(reading);
	try {
		let page = list.list.value;
		while (page.moreAfter && page.rows.length < end) {
			const before = page.rows.length;
			await list.more(reading);
			page = await until(list.list, (value) => !value.moreAfter || value.rows.length > before, reading);
		}
		if (list.state.value.kind !== "live") throw new ToolError(unavailable);
		const more = page.moreAfter || page.rows.length > end;
		return {
			rows: page.rows.slice(after, end).map(({ workspace, parent, kind, name, archivedAt }) => ({
				workspace,
				parent,
				kind,
				name,
				archived_at: archivedAt,
			})),
			...(more && (end < windowLimit ? { next: end } : { truncated: true })),
		};
	} catch (error) {
		if (deadline.aborted) throw new ToolError("Archive listing changed or timed out. List again.");
		throw error;
	} finally {
		await followed.stop();
	}
}

async function source(ctx: Call["ctx"], { workspace, expected_parent }: Static<typeof target>, restoring = false) {
	const place = restoring ? await ctx.get(ArchivedPlace, { workspace }) : await ctx.get(Workspace, { workspace });
	function currentParent() {
		if (place.state.value.kind !== "live") return null;
		if ("parent" in place) return place.parent.value;
		const info = place.info.value;
		return info.present ? info.parent : null;
	}
	const parent = currentParent();
	if (!parent || parent !== expected_parent) throw new ToolError(unavailable);
	const move = withTicks(await ctx.get(Workspace, { workspace: parent }), "move");
	// Recheck after opening the parent: a denied ArchivedPlace can carry an empty parent (Global's
	// alias). Native restore permits buried children through a live ancestor; accept only a direct row.
	if (!move || move.state.value.kind !== "live" || currentParent() !== parent) throw new ToolError(unavailable);
	return { move, parent };
}

async function setArchived(ctx: Call["ctx"], args: Static<typeof target>, archived: boolean) {
	const { workspace } = args;
	const { move, parent } = await source(ctx, args, !archived);
	const result = await move.archiveWorkspace({ workspace, archived }, ctx);
	return { workspace, parent, archived: result.archived };
}

function losses(report: MoveReport) {
	const things = report.things.slice(0, reportLimit).map(({ thing, kind, name }) => ({ thing, kind, name }));
	const shown = new Set(things.map(({ thing }) => thing));
	const parties = report.parties
		.slice(0, reportLimit)
		.map(({ party, name, unnamed, role }) =>
			unnamed ? { kind: party.kind, role, unnamed } : { ...party, name, role },
		);
	// Choices can refer to things counted but not shown. Never recover a hidden ID through a choice
	// or forward arbitrary plugin message parameters.
	const choices = report.choices.slice(0, reportLimit).map(({ thing, what, count }) => ({
		...(shown.has(thing) && { thing }),
		what: `${what.namespace.slice(0, 200)}:${what.key.slice(0, 200)}`,
		count,
	}));
	const { roles, invites } = report.groupUses;
	return {
		things,
		unseen_things: report.unseenThings,
		parties,
		unseen_parties: report.unseenParties,
		group_uses: { roles, invites },
		choices,
		archived_left_out: report.archivedLeftOut,
		truncated: [report.things, report.parties, report.choices].some((rows) => rows.length > reportLimit),
	};
}

async function preview(ctx: Call["ctx"], args: Static<typeof moving>) {
	const { workspace, to } = args;
	const { parent } = await source(ctx, args);
	const held = await ctx.get(MovePreview, { parent, workspace, to });
	if (held.state.value.kind !== "live") throw new ToolError(unavailable);
	return { workspace, from: parent, to, ...losses(held.report.value) };
}

async function relocate(ctx: Call["ctx"], args: Static<typeof moving>) {
	const { workspace, to } = args;
	const { move, parent } = await source(ctx, args);
	// Native commit checks the direct parent, Move at both ends and Share on the child, preview or not.
	const { roles, invites } = await move.moveWorkspace({ workspace, to }, ctx);
	return { workspace, from: parent, to, roles, invites };
}

export const lifecycleTools: Tool[] = [
	tool({
		name: "roam.workspace.archived",
		readOnly: true,
		description:
			"List archived workspaces and sessions below this workspace, newest first. Only live parents; visibility does not grant restore.",
		input: obj({
			workspace: workspaceId,
			after: opt(
				described(
					int({ min: 0, max: windowLimit - 1 }),
					"Pass next for another 50 rows. If truncated, narrow the workspace.",
				),
			),
		}),
		run: ({ workspace, after = 0 }, { ctx }) => checked(archivedPage(ctx, workspace, after), unavailable),
	}),
	tool({
		name: "roam.workspace.archive",
		openWorld: true,
		destructive: true,
		description:
			"Archive a workspace or session and its live subtree. Freezes work and closes requests. Check state before retrying.",
		input: target,
		run: (args, { ctx }) => checked(setArchived(ctx, args, true), unavailable),
	}),
	tool({
		name: "roam.workspace.restore",
		openWorld: true,
		destructive: true,
		description:
			"Restore a workspace or session and what was archived with it. Work may resume; requests stay closed.",
		input: target,
		run: (args, { ctx }) => checked(setArchived(ctx, args, false), unavailable),
	}),
	tool({
		name: "roam.workspace.preview_move",
		readOnly: true,
		description:
			"Preview what a workspace or session move could cost: access, things, group roles, invites and choices. Not approval or a lock.",
		input: moving,
		run: (args, { ctx }) => checked(preview(ctx, args), unavailable),
	}),
	tool({
		name: "roam.workspace.move",
		destructive: true,
		description:
			"Move a workspace or session subtree, keeping IDs. Changes access and inheritance; can drop group roles and invites. Preview first.",
		input: moving,
		run: (args, { ctx }) => checked(relocate(ctx, args), unavailable),
	}),
];
