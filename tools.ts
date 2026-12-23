import {
	type Ctx,
	checkValue,
	described,
	isChordError,
	NAME_MAX,
	type PersonId,
	type PiRoamPrincipal,
	type Schema,
	type SessionId,
	type Static,
	str,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import type { ServerRuntime } from "@earendil-works/pi-roam/v1/server";

export type Persona = { person: PersonId; name: string };
// ctx holds Roam objects AS the authenticated client, never the owner's agent.
export type Call = { ctx: Ctx<PiRoamPrincipal>; who: Persona; runtime: ServerRuntime };
export class ToolError extends Error {}

// Public IDs are concrete. In particular, never accept the empty native alias for Global.
export const workspaceId = str<WorkspaceId>({ min: 1, max: 200 });
export const sessionId = described(
	str<SessionId>({ min: 1, max: 200 }),
	"Session ID from roam.session.list or roam.session.create.",
);
export const nameField = str({ min: 1, max: NAME_MAX, pattern: "\\S" });

// Native repeated-send and Question keys include the namespace in their 200-character limit.
const prefix = "roam-mcp:";
export const requestKey = described(
	str({ min: 1, max: 200 - prefix.length, pattern: "\\S" }),
	"Fresh unique ID, e.g. a UUID. Keep it unchanged only for an identical retry.",
);
export function nativeKey(id: string) {
	return `${prefix}${id}`;
}

// A native refusal can quote private text, machine errors or other data. Send only our own explanation.
export async function checked<T>(call: Promise<T>, refusal: string): Promise<T> {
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

export type Tool = {
	name: string;
	description: string;
	input: Schema;
	readOnly?: boolean;
	destructive?: boolean;
	run: (args: unknown, call: Call) => Promise<unknown>;
};
export function tool<S extends Schema>(
	spec: Omit<Tool, "input" | "run"> & { input: S; run: (args: Static<S>, call: Call) => Promise<unknown> },
): Tool {
	return {
		...spec,
		run: async (args, call) => {
			if (checkValue(spec.input, args) !== undefined)
				throw new ToolError(`Invalid arguments for ${spec.name}. Check tools/list for the exact schema.`);
			return spec.run(args as Static<S>, call);
		},
	};
}
