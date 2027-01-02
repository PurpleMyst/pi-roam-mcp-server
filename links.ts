import {
	Locate,
	NOT_ASKED,
	PublicBase,
	sessionOf,
	type ThingId,
	type ThingListRow,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { callerKey, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import type { Call, Tool } from "./contributions.ts";

export function unavailable(url_reason: string) {
	return { url: null, url_reason };
}

export async function publicBase(ctx: Call["ctx"]) {
	try {
		const ref = await ctx.get(PublicBase, {}, { readyTimeout: 500 });
		const base = ref.base.value;
		if (!base || ref.state.value.kind !== "live") return null;
		const u = new URL(base);
		if (
			!/^https?:$/.test(u.protocol) ||
			u.username ||
			u.password ||
			u.search ||
			u.hash ||
			/(^|\.)localhost\.?$|^127\.|^\[::1\]$|^0\.0\.0\.0$/i.test(u.hostname)
		)
			return null;
		return base.replace(/\/$/, "");
	} catch {
		return null;
	}
}

// Roam 1.12 atPath: keep relay prefixes and let the browser resolve ancestry at arrival.
export function arrival(base: string | null, workspace: string, piece: string[] = [], coding = false) {
	if (!base) return unavailable("no_public_base");
	const parts = ["at", "w", workspace, ...piece];
	if (parts.some((s) => !s || s === "." || s === ".." || !s.isWellFormed())) return unavailable("invalid_segment");
	const path = parts.map((s) => encodeURIComponent(s).replaceAll("%3A", ":")).join("/");
	return { url: `${base}/${path}${coding ? "?app=pi.coding.app" : ""}` };
}

// Do not guess the app from a Thing kind (third-party views may serve several apps).
// Use the caller-visible placement: a Coding project/session normally opens in Coding,
// but an explicit Things target can otherwise be resolved through Home.
export async function codingWorkspace(ctx: Call["ctx"], workspace: WorkspaceId) {
	try {
		const here = await ctx.get(Workspace, { workspace }, { readyTimeout: 500 });
		if (here.state.value.kind !== "live" || !here.info.value.present) return false;
		return here.info.value.kind === Project.name || here.info.value.kind === SessionWorkspace.name;
	} catch {
		return false;
	}
}

export function thingLink(
	base: string | null,
	via: WorkspaceId,
	row: ThingListRow,
	tools: readonly Tool[],
	coding = false,
) {
	if (row.hidden || row.blocked || !row.available || !row.letIn || !row.ticks.includes("read"))
		return unavailable("read_unavailable");
	if (!tools.some(({ target }) => target?.mainView && target.kind.name === row.kind && target.tick === "read"))
		return unavailable("unsupported_view");
	return arrival(base, via, ["t", row.thing], coding);
}

// Optional enrichment after a successful operation, including a committed create.
export async function viewLinks(
	ctx: Call["ctx"],
	via: WorkspaceId,
	thing: ThingId,
	kind: string,
	tools: () => readonly Tool[],
) {
	try {
		const base = await publicBase(ctx);
		if (!base) return unavailable("no_public_base");
		const place = await ctx.get(Locate, { ...NOT_ASKED, workspace: via, thing }, { readyTimeout: 500 });
		const at = place.located.value;
		if (
			place.state.value.kind !== "live" ||
			at.kind !== "ready" ||
			(at.placement !== "here" && at.placement !== "above") ||
			at.row.kind !== kind
		)
			return unavailable("read_unavailable");
		const direct = thingLink(base, via, at.row, tools(), await codingWorkspace(ctx, via));
		if (!direct.url) return direct;
		try {
			const here = await ctx.get(Workspace, { workspace: via }, { readyTimeout: 500 });
			if (
				here.info.value.present &&
				here.info.value.kind === SessionWorkspace.name &&
				ctx.principal?.kind === "person"
			) {
				const access = await ctx.get(
					SessionAccess,
					{ session: sessionOf(via), callerKey: callerKey(ctx.principal) },
					{ readyTimeout: 500 },
				);
				if (access.answer.value?.ticks.includes("read"))
					return { ...direct, session_url: arrival(base, via, ["-", "~thing", thing], true).url };
			}
		} catch {
			/* Direct shares need not include workspace access. */
		}
		return direct;
	} catch {
		return unavailable("read_unavailable");
	}
}
