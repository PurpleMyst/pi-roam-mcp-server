import { contribute, defineFacet, obj } from "@earendil-works/pi-roam/v1";
import {
	Authenticators,
	Http,
	type HttpRequest,
	type HttpRoute,
	People,
	PersonsRemoved,
	ServerCommands,
	ServerRuntime,
} from "@earendil-works/pi-roam/v1/server";
import { collabTools } from "./collab.ts";
import { decisionTools } from "./decisions.ts";
import { docsTools } from "./docs.ts";
import { openEvents } from "./events.ts";
import { lifecycleTools } from "./lifecycle.ts";
import { modelTools } from "./models.ts";
import { Peers } from "./peers.ts";
import { roamMcp } from "./plugin.ts";
import { protocol } from "./protocol.ts";
import { sessionTools } from "./sessions.ts";
import { canRead, observer, streamTools } from "./stream.ts";
import { thingTools } from "./things.ts";
import { type Call, type Persona, tool } from "./tools.ts";
import { vcsTools } from "./vcs.ts";
import { workshopTools } from "./workshop.ts";

const path = roamMcp.route("mcp");

export default defineFacet((host) => {
	contribute(host, roamMcp.id("bridge"), (self) => {
		const catalog = [
			tool({
				name: "roam.person.self",
				description: "Get my person ID and current display name.",
				readOnly: true,
				input: obj({}),
				run: async (_, call) => call.who,
			}),
			...docsTools,
			...sessionTools,
			...collabTools,
			...thingTools(self),
			...modelTools(self),
			...decisionTools,
			...streamTools,
			...lifecycleTools,
			...vcsTools,
			...workshopTools,
		];
		// Stable discovery order within each group. Transcript reads can resume work.
		const respond = protocol(catalog.sort((a, b) => Number(!!b.readOnly) - Number(!!a.readOnly)));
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
				{ ctx: ctx as Call["ctx"], who: grant.who, runtime: runtime.value },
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
	});
});
