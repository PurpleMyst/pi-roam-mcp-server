// Public server contract, v1. The host checks input before invoking run as the authenticated person.
import {
	type AnyKind,
	type Ctx,
	type PersonId,
	type PiRoamPrincipal,
	plugin,
	type Schema,
	type Static,
} from "@earendil-works/pi-roam/v1";
import type { ServerRuntime } from "@earendil-works/pi-roam/v1/server";

export type Persona = { person: PersonId; name: string };
/** Optional telemetry witness. Only set IDs from a native authorization/visibility gate;
 * never pass raw arguments, paths, prompts, output or exception text. */
export type AuditTarget = {
	workspace?: string;
	session?: string;
	conversation?: string;
	entry?: string;
	thing?: string;
	machine?: string;
};
export type Call = {
	audit?: {
		target(value: AuditTarget): void;
		correlate(kind: "request" | "file", value: string): void;
	};
	ctx: Ctx<PiRoamPrincipal>;
	who: Persona;
	runtime: ServerRuntime;
	/** Only explicitly safe error messages may cross the bridge. */
	refuse(message: string): never;
	/** Return metadata with an MCP image block, not base64 in the text. */
	picture(metadata: object, png: string): unknown;
};

export type Tool = {
	name: string;
	// Discovery metadata, never a dispatch table. No tick means the workspace Make offer.
	target?: { kind: AnyKind; tick?: string; home?: boolean; mainView?: string };
	description: string;
	input: Schema;
	readOnly?: boolean;
	destructive?: boolean;
	openWorld?: boolean;
	run: (args: unknown, call: Call) => Promise<unknown>;
};
export function tool<S extends Schema>(
	spec: Omit<Tool, "input" | "run"> & { input: S; run: (args: Static<S>, call: Call) => Promise<unknown> },
): Tool {
	return spec as Tool;
}

export const McpTools = plugin("purplemyst.mcp").registry<readonly Tool[], readonly Tool[]>("tools", { version: 1 });
