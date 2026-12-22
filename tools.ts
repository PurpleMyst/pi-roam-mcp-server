import {
	type Ctx,
	checkValue,
	type PersonId,
	type PiRoamPrincipal,
	type Schema,
	type Static,
} from "@earendil-works/pi-roam/v1";
import type { ServerRuntime } from "@earendil-works/pi-roam/v1/server";

export type Persona = { person: PersonId; name: string };
// ctx holds Roam objects AS the authenticated client, never the owner's agent.
export type Call = { ctx: Ctx<PiRoamPrincipal>; who: Persona; runtime: ServerRuntime };
export class ToolError extends Error {}
export type Tool = {
	name: string;
	description: string;
	input: Schema;
	readOnly?: boolean;
	destructive?: boolean;
	idempotent?: boolean;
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
