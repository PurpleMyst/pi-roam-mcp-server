import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Context, type JsonValue, type PersonId, Workspace } from "@earendil-works/pi-roam/v1";
import {
	hashToken,
	matchesHash,
	newToken,
	People,
	type ServerRuntime,
	Things,
} from "@earendil-works/pi-roam/v1/server";
import { Activity } from "./activity.ts";
import { roamMcp } from "./plugin.ts";
import type { Persona } from "./tools.ts";
import { installed, Tunnel } from "./tunnel.ts";

// Neither the token nor a key to another identity ever crosses the control socket.
type Peer = { alias: string; person: PersonId; name: string; hash: string | null; tunnel?: string };
class Refused extends Error {}

function replace(path: string, text: string) {
	const temp = `${path}.${newToken(8)}`;
	try {
		writeFileSync(temp, text, { mode: 0o600, flag: "wx", flush: true });
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

export class Peers {
	readonly runtime: ServerRuntime;
	readonly dir: string;
	readonly activity: Activity;
	private readonly file: string;
	private peers: Peer[];
	private readonly tunnels = new Map<string, Tunnel>();
	private tail: Promise<unknown> = Promise.resolve();
	constructor(runtime: ServerRuntime) {
		this.runtime = runtime;
		this.dir = join(runtime.dataDir, "roam-mcp");
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		this.file = join(this.dir, "people.json");
		this.activity = new Activity(this.dir);
		try {
			const doc = JSON.parse(readFileSync(this.file, "utf8"));
			if (doc.version !== 1 || !Array.isArray(doc.peers)) throw new Error("Unsupported Pi Roam MCP Server store");
			this.peers = doc.peers;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
			this.peers = [];
		}
		for (const peer of this.peers) this.start(peer);
	}
	private start(p: Peer) {
		if (p.hash && p.tunnel) this.tunnels.set(p.alias, new Tunnel(this.dir, p.alias, p.tunnel, () => this.url()));
	}
	private async stop(alias: string) {
		const old = this.tunnels.get(alias);
		this.tunnels.delete(alias);
		await old?.close();
	}

	url() {
		const address = this.runtime.listening();
		if (!address) return undefined;
		return `http://127.0.0.1:${address.port}${roamMcp.route("mcp")}`;
	}

	// Bind the bearer to a freshly looked-up native person; no interpretation of the supplied client name.
	lookup(token: string) {
		return this.peers.find((p) => p.hash !== null && matchesHash(token, p.hash))?.person;
	}
	active(who: Persona) {
		return this.peers.some((p) => p.person === who.person && p.hash !== null);
	}
	private authPath(alias: string) {
		return join(this.dir, `${alias}.authorization`);
	}
	private commit(next: Peer) {
		const peers = [...this.peers.filter((p) => p.alias !== next.alias), next];
		replace(this.file, `${JSON.stringify({ version: 1, peers })}\n`);
		this.peers = peers;
	}
	private issue(p: Peer) {
		const token = `roam_mcp_${newToken()}`;
		replace(this.authPath(p.alias), `Bearer ${token}\n`);
		const active = { ...p, hash: hashToken(token) };
		this.commit(active);
		return active;
	}
	private show(p: Peer) {
		const { alias, person, name } = p;
		return {
			alias,
			person,
			name,
			enabled: p.hash !== null,
			authorizationFile: p.hash === null ? null : this.authPath(alias),
			tunnel: p.tunnel ?? null,
		};
	}

	command(context: Context, input?: JsonValue): Promise<JsonValue> {
		const done = this.tail.then(() => this.execute(context, input));
		this.tail = done.catch(() => {});
		return done.then(
			(data) => ({ ok: true, data }),
			(err) => ({
				ok: false,
				error:
					err instanceof Refused
						? err.message
						: "Operation failed. Inspect Pi Roam MCP Server status and Roam People before retrying.",
			}),
		);
	}

	private async execute(context: Context, input?: JsonValue): Promise<JsonValue> {
		if (!input || typeof input !== "object" || Array.isArray(input)) throw new Refused("Expected command arguments.");
		const { action, alias, name } = input;
		if (action === "activity") return { activity: this.activity.recent() };
		const url = this.url();
		if (!url) throw new Refused("Pi is starting.");
		if (action === "status")
			return {
				url,
				peers: await Promise.all(
					this.peers.map(async (p) => ({
						...this.show(p),
						health: (await this.tunnels.get(p.alias)?.status()) ?? null,
					})),
				),
			};
		if (typeof alias !== "string" || !/^[a-z][a-z0-9_-]{0,39}$/.test(alias))
			throw new Refused(
				"Use a lowercase alias of 1–40 letters, digits, underscores or dashes starting with a letter.",
			);
		const prior = this.peers.find((p) => p.alias === alias);
		if (action === "create") {
			if (prior) throw new Refused("Alias already used. Check status.");
			if (
				typeof name !== "string" ||
				!name.trim() ||
				name !== name.trim() ||
				name.length > 80 ||
				/\p{Cc}/u.test(name)
			)
				throw new Refused("Specify a display name of 1–80 printable characters.");
			const entry = await this.runtime.host.root(async (ctx) => {
				const people = await ctx.get(People, {});
				const things = await ctx.get(Things, {});
				const workspace = await ctx.get(Workspace, { workspace: await things.pi({}, ctx) });
				if (!workspace.setRole) throw new Refused("Global role management unavailable.");
				const person = await people.createPerson({ name, madeBy: { kind: "plugin", plugin: roamMcp.name } }, ctx);
				// Grant once, at explicit enrollment. Restarts and rotations never override a human's role changes.
				await workspace.setRole({ party: { kind: "person", person }, role: "editor" }, ctx);
				return { alias, person, name, hash: null };
			}, context);
			return { url, ...this.show(this.issue(entry)) };
		}
		if (!prior || prior.hash === null) throw new Refused("No active persona with that alias.");
		if (action === "rotate") {
			const next = this.issue(prior);
			await this.stop(alias);
			this.start(next);
			return { url, ...this.show(next) };
		}
		if (action === "tunnel") {
			const id = input.id;
			if (typeof id !== "string" || !/^tunnel_[a-zA-Z0-9_-]{8,100}$/.test(id))
				throw new Refused("Expected a dedicated tunnel ID.");
			if (this.peers.some((p) => p.tunnel === id && p.alias !== alias))
				throw new Refused("Tunnel already connected to another persona.");
			if (prior.tunnel && prior.tunnel !== id) throw new Refused("Use untunnel before changing the tunnel ID.");
			if (!installed(this.dir, alias))
				throw new Refused("Check the local tunnel-client and private key file. Linux with setpriv required.");
			const next = { ...prior, tunnel: id };
			this.commit(next);
			await this.stop(alias);
			this.start(next);
			return this.show(next);
		}
		if (action === "revoke" || action === "untunnel") {
			const next = { ...prior };
			delete next.tunnel;
			if (action === "revoke") next.hash = null;
			this.commit(next);
			await this.stop(alias);
			rmSync(join(this.dir, `${alias}.key`), { force: true });
			if (!next.hash) rmSync(this.authPath(alias), { force: true });
			return this.show(next);
		}
		throw new Refused("Unknown Pi Roam MCP Server command.");
	}
	async close() {
		await this.tail;
		await Promise.all([...this.tunnels.keys()].map((alias) => this.stop(alias)));
	}
}
