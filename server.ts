import { contribute, defineFacet, obj } from "@earendil-works/pi-roam/v1";
import {
	Authenticators,
	Http,
	type HttpRequest,
	type HttpRoute,
	People,
	ServerCommands,
	ServerRuntime,
} from "@earendil-works/pi-roam/v1/server";
import { collabTools } from "./collab.ts";
import { decisionTools } from "./decisions.ts";
import { openEvents } from "./events.ts";
import { Peers } from "./peers.ts";
import { roamMcp } from "./plugin.ts";
import { protocol } from "./protocol.ts";
import { sessionTools } from "./sessions.ts";
import { canRead, observer, streamTools } from "./stream.ts";
import { type Call, type Persona, tool } from "./tools.ts";
import { workshopTools } from "./workshop.ts";

const path = roamMcp.route("mcp");
const respond = protocol([
	...workshopTools,
	...decisionTools,
	...streamTools,
	...sessionTools,
	...collabTools,
	tool({
		name: "roam_whoami",
		description:
			"Check which Pi Roam person this connection acts as. The person ID is stable across renames and bearer rotations.",
		readOnly: true,
		input: obj({}),
		run: async (_, call) => call.who,
	}),
]);

export default defineFacet((host) => {
	contribute(host, roamMcp.id("bridge"), (self) => {
		const runtime = self.registry(ServerRuntime);
		const people = self.get(People, {});
		const bridge = self.open(
			async () => {
				const server = runtime.value;
				const peers = new Peers(server);
				try {
					const events = openEvents({
						dir: peers.dir,
						observe: observer(server),
						canRead: async (who, session) => peers.active(who) && (await canRead(server, who, session)),
					});
					return { peers, events };
				} catch (error) {
					await peers.close();
					throw error;
				}
			},
			async ({ peers, events }) => {
				events.close();
				await peers.close();
			},
		);
		self.contribute(ServerCommands, {
			name: "roam-mcp",
			run: (context, args) => bridge.value.peers.command(context, args),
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
		self.contribute(Http, {
			routes: {
				[`POST ${path}`]: post,
				[`GET ${path}`]: {
					public: true,
					handler: async () => ({ kind: "error", status: 405, headers: { Allow: "POST" } }),
				},
			},
		});
	});
});
