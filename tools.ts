import {
	checkValue,
	described,
	isChordError,
	NAME_MAX,
	type Schema,
	type SessionId,
	str,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import type { Tool } from "./contributions.ts";

export { type Call, type Persona, type Tool, tool } from "./contributions.ts";

export class Picture {
	readonly metadata: object;
	readonly png: string;
	constructor(metadata: object, png: string) {
		this.metadata = metadata;
		this.png = png;
	}
}
export class ToolError extends Error {
	readonly reason: import("./activity.ts").AuditReason;
	constructor(message: string, reason: import("./activity.ts").AuditReason = "refused") {
		super(message);
		this.reason = reason;
	}
}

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
	str({ min: 1, max: 200 - prefix.length, pattern: "^\\S(?:[\\s\\S]*\\S)?$" }),
	"Fresh ID, no outer whitespace. Reuse only for an identical retry.",
);
export function nativeKey(id: string) {
	return `${prefix}${id}`;
}

export function textPage(text: string, offset: number, limit: number) {
	let index = 0;
	let page = "";
	for (const point of text) {
		if (index === offset + limit) return { text: page, next_offset: index };
		if (index++ >= offset) page += point;
	}
	return { text: page };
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
			throw new ToolError(refusal, "unavailable");
		throw error;
	}
}

// Only repeat schema-declared path segments, never an unknown key or the validator's
// message (a union can report just its first alternative). Arrays contribute indices.
type Shape = { properties?: Record<string, Shape>; items?: Shape; anyOf?: Shape[]; oneOf?: Shape[] };
function children(schema: Shape, field: string): Shape[] {
	if (schema.properties && Object.hasOwn(schema.properties, field)) return [schema.properties[field]];
	if (schema.items && /^(0|[1-9]\d{0,7})$/.test(field)) return [schema.items];
	return (schema.anyOf ?? schema.oneOf ?? []).flatMap((branch) => children(branch, field));
}
function invalidAt(schema: Schema, error: string) {
	const unknown = error.endsWith(": unknown field");
	// checkValue escapes / in keys, so the final segment belongs to the unknown key, even if it contains ": ".
	const path = error.slice(0, unknown ? error.lastIndexOf("/") : error.indexOf(": "));
	let pointer = "";
	let nodes: Shape[] = [schema as Shape];
	for (const part of path.slice(1, 121).split("/")) {
		nodes = nodes.flatMap((node) => children(node, part));
		if (!nodes.length) break;
		pointer += `/${part}`;
	}
	return `${pointer ? ` at ${pointer}` : ""}${unknown ? " (unknown field)" : ""}`;
}

export function validate(spec: Tool, args: unknown) {
	const error = checkValue(spec.input, args);
	if (error !== undefined)
		throw new ToolError(
			`Invalid arguments for ${spec.name}${invalidAt(spec.input, error)}. Check tools/list.`,
			"invalid_args",
		);
}
