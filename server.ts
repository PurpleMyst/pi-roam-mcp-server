import {
	allow,
	checkValue,
	collectedByKey,
	constant,
	defineFacet,
	deny,
	method,
	obj,
	type PersonId,
	SessionId,
} from "@earendil-works/pi-roam/v1";
import { MENTIONS_MAX } from "@earendil-works/pi-roam/v1/mentions";
import {
	Authenticators,
	Http,
	type HttpRequest,
	type HttpRoute,
	Marked,
	People,
	PersonsRemoved,
	ServerCommands,
	ServerRuntime,
} from "@earendil-works/pi-roam/v1/server";
import { collabTools } from "./collab.ts";
import { McpTools } from "./contributions.ts";
import { decisionTools } from "./decisions.ts";
import { docsTools } from "./docs.ts";
import { openEvents } from "./events.ts";
import { lifecycleTools } from "./lifecycle.ts";
import { MentionFeed, mentionFields, type Report } from "./mentions.ts";
import { modelTools } from "./models.ts";
import { Peers } from "./peers.ts";
import { roamMcp } from "./plugin.ts";
import { protocol } from "./protocol.ts";
import { sessionTools } from "./sessions.ts";
import { canRead, observer, streamTools } from "./stream.ts";
import { thingTools } from "./things.ts";
import { type Call, type Persona, Picture, type Tool, ToolError, tool } from "./tools.ts";
import { vcsTools } from "./vcs.ts";
import { workshopTools } from "./workshop.ts";

const path = roamMcp.route("mcp");
const Bridge = roamMcp.local("bridge", {
	version: 2,
	params: {},
	members: { mention: method(obj({ session: SessionId, ...mentionFields })) },
});

// Pi’s transcript resolves @labels on the page, not in the stored answer. Use the same longest
// whole-word match in visible prose; code examples, links and quoted replies never send notifications.
function addressed({ answer, labels }: Extract<Report, { answer: string }>) {
	const people = new Set<PersonId>();
	// Let Marked consume paired inline quotations as a unit, including any emphasis inside.
	const markdown = new Marked({
		extensions: [
			{
				name: "quotation",
				level: "inline",
				start: (src) => src.search(/["'“‘«]/),
				tokenizer(src, tokens) {
					if (src.startsWith("'") && /[\p{L}\p{N}]$/u.test(tokens.at(-1)?.raw ?? "")) return;
					const raw = /^(?:"[^"\n]*"|'[^'\n]*'(?![\p{L}\p{N}])|“[^“”\n]*”|‘[^‘’\n]*’|«[^«»\n]*»)/u.exec(src)?.[0];
					if (raw) return { type: "quotation", raw };
				},
			},
		],
	});
	labels.sort((a, b) => b.label.length - a.label.length);
	markdown.walkTokens(markdown.lexer(answer), (token) => {
		if (token.type === "blockquote" || token.type === "link" || token.type === "image") token.tokens = [];
		if (token.type !== "text" || token.tokens || token.escaped) return;
		const text = token.text;
		const starts = /(?<![\p{L}\p{N}_])@/gu;
		while (starts.exec(text)) {
			const start = starts.lastIndex;
			const found = labels.find(
				({ label }) => text.startsWith(label, start) && !/^[\p{L}\p{N}_]/u.test(text.slice(start + label.length)),
			);
			if (!found) continue;
			starts.lastIndex += found.label.length;
			if (found.person) people.add(found.person);
		}
	});
	return [...people].slice(0, MENTIONS_MAX);
}

// A malformed optional declaration must not break discovery or dispatch for other plugins.
function validTool(t: Tool) {
	try {
		if (typeof t.name !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(t.name)) return false;
		if (typeof t.description !== "string" || typeof t.run !== "function" || t.input.type !== "object") return false;
		const { target } = t;
		if (target !== undefined) {
			if (target.kind.kind !== "thing" || !target.kind.contract || !target.kind.info) return false;
			if (target.mainView !== undefined && (typeof target.mainView !== "string" || !target.mainView)) return false;
			if (target.tick !== undefined && (typeof target.tick !== "string" || !target.tick)) return false;
		}
		for (const hint of [t.readOnly, t.destructive, t.openWorld, target?.home])
			if (hint !== undefined && typeof hint !== "boolean") return false;
		checkValue(t.input, {}); // Compile now; required fields may be absent.
		return true;
	} catch {
		return false;
	}
}

export default defineFacet((host) => {
	host.serve(McpTools, {
		compose(table, { report }) {
			// Chord identifies plugins by installation path. Only our Bridge object supplies core tools.
			const core = (row: (typeof table)[number]) => Number(row.type === Bridge.name);
			const valid = table
				.map((row) => {
					const value: Tool[] = Array.isArray(row.value) ? row.value.filter(validTool) : [];
					if (!Array.isArray(row.value) || value.length !== row.value.length)
						report({ message: "Invalid MCP tool declaration", plugins: [row.plugin] });
					return { ...row, value };
				})
				.sort((a, b) => core(b) - core(a));
			return Array.from(collectedByKey(valid, (t) => t.name, report).values(), (row) => row.value).sort(
				(a, b) => Number(!!b.readOnly) - Number(!!a.readOnly),
			);
		},
	});
	host.serve(
		MentionFeed,
		(_params, _principal, { session }, self) => {
			const bridge = self.get(Bridge, {});
			return {
				publish: async (report, ctx) => {
					if ("actor" in report) return bridge.mention({ ...report, session }, ctx);
					const people = addressed(report);
					if (!people.length) return null;
					return bridge.mention({ people, session, conversation: report.conversation, entry: report.entry }, ctx);
				},
			};
		},
		{
			admit: (_params, principal) =>
				constant(
					principal.kind === "worker" ? allow({ session: principal.session }) : deny("Session workers only."),
				),
		},
	);
	host.serve(Bridge, (_params, self) => {
		const tools = self.registry(McpTools);
		const { operations, available } = thingTools(self, () => tools.value);
		self.contribute(McpTools, [
			tool({
				name: "roam.person.self",
				description: "Get my person ID and current display name.",
				readOnly: true,
				input: obj({}),
				run: async (_, call) => call.who,
			}),
			...docsTools,
			...sessionTools,
			...collabTools(() => tools.value.filter(available)),
			...operations,
			...modelTools(self),
			...decisionTools,
			...streamTools,
			...lifecycleTools,
			...vcsTools,
			...workshopTools,
		]);
		const respond = protocol(() => tools.value.filter(available));
		const runtime = self.registry(ServerRuntime);
		const people = self.get(People, {});
		const bridge = self.open(
			async () => {
				const server = runtime.value;
				const peers = new Peers(server, people);
				const events = openEvents({
					dir: peers.dir,
					observe: observer(server),
					canRead: async (who, session) => peers.active(who) && (await canRead(server, who, session)),
				});
				return { peers, events };
			},
			async ({ peers, events }) => {
				try {
					await peers.close();
				} finally {
					events.close();
				}
			},
		);
		self.onLive((ctx) => bridge.value.peers.startup(ctx, bridge.value.events));
		self.contribute(PersonsRemoved, (persons) => bridge.value.peers.removed(persons, bridge.value.events));
		self.contribute(ServerCommands, {
			name: "roam-mcp",
			run: (context, args) => bridge.value.peers.command(context, bridge.value.events, args),
		});
		// A normal Pi sign-in is insufficient. Conversely, never accept a connector token as a Pi sign-in.
		const granted = new WeakMap<HttpRequest, { who: Persona; token: string }>();
		self.contribute(Authenticators, async (request, context) => {
			if (
				request.path !== path ||
				request.method !== "POST" ||
				request.provenance.kind !== "local" ||
				request.headers.has("upgrade")
			)
				return;
			const token = /^Bearer (roam_mcp_[a-z0-9_-]{43})$/i.exec(request.headers.get("authorization") ?? "")?.[1];
			if (!token) return;
			const person = bridge.value.peers.lookup(token);
			if (!person) return;
			const who = await people.named({ person }, context);
			if (!who) return;
			granted.set(request, { who, token });
			return { kind: "person", ...who };
		});
		const post: HttpRoute = async (request, ctx) => {
			const grant = granted.get(request);
			if (!grant || ctx.principal?.kind !== "person" || ctx.principal.person !== grant.who.person)
				return { kind: "error", status: 401 };
			if (request.query.size) return { kind: "error", status: 400 };
			const { peers, events } = bridge.value;
			return respond(
				request,
				{
					ctx: ctx as Call["ctx"],
					who: grant.who,
					runtime: runtime.value,
					refuse(message) {
						throw new ToolError(message);
					},
					picture: (metadata, png) => new Picture(metadata, png),
				},
				events,
				peers.activity,
				() => peers.lookup(grant.token) === grant.who.person,
			);
		};
		const methodNotAllowed: HttpRoute = async () => ({ kind: "error", status: 405, headers: { Allow: "POST" } });
		const postOnly = { public: true, handler: methodNotAllowed } as const;
		self.contribute(Http, {
			routes: {
				[`POST ${path}`]: post,
				[`GET ${path}`]: postOnly,
				[`PUT ${path}`]: postOnly,
				[`PATCH ${path}`]: postOnly,
				[`DELETE ${path}`]: postOnly,
				[`OPTIONS ${path}`]: postOnly,
			},
		});
		return {
			mention: async (report) => {
				await bridge.value.events.mention(report);
				return null;
			},
		};
	});
});
