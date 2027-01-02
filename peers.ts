import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Context, type JsonValue, type PersonId, type Reference, Workspace } from "@earendil-works/pi-roam/v1";
import {
	hashToken,
	matchesHash,
	newToken,
	People,
	type ServerRuntime,
	Things,
} from "@earendil-works/pi-roam/v1/server";
import { Activity, activityQuery } from "./activity.ts";
import { privateDirectory } from "./control.ts";
import type { openEvents } from "./events.ts";
import { roamMcp } from "./plugin.ts";
import type { Persona } from "./tools.ts";
import { installed, Tunnel } from "./tunnel.ts";

// Neither the token nor a key to another identity ever crosses the control socket.
type Peer = { alias: string; person: PersonId; name: string; hash: string | null; tunnel?: string };
type Events = ReturnType<typeof openEvents>;
const validAlias = /^[a-z][a-z0-9_-]{0,39}$/;
class Refused extends Error {}

function staged(path: string, text: string, publish: (temp: string) => void) {
	const temp = `${path}.${newToken(8)}`;
	try {
		writeFileSync(temp, text, { mode: 0o600, flag: "wx", flush: true });
		publish(temp);
	} finally {
		rmSync(temp, { force: true });
	}
}

export class Peers {
	readonly runtime: ServerRuntime;
	readonly dir: string;
	readonly activity: Activity;
	private readonly file: string;
	private readonly people: Reference<typeof People>;
	private peers: Peer[];
	private readonly tunnels = new Map<string, Tunnel>();
	private tail: Promise<unknown> = Promise.resolve();
	constructor(runtime: ServerRuntime, people: Reference<typeof People>) {
		this.runtime = runtime;
		this.people = people;
		this.dir = join(runtime.dataDir, "roam-mcp");
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		if (!privateDirectory(lstatSync(this.dir)))
			throw new Error("Pi Roam MCP Server needs an owned, private roam-mcp directory (chmod 700).");
		this.file = join(this.dir, "people.json");
		this.activity = new Activity(this.dir);
		try {
			if (!lstatSync(this.file).isFile()) throw new Error("Expected a regular people.json file.");
			const doc = JSON.parse(readFileSync(this.file, "utf8"));
			if (
				doc.version !== 1 ||
				!Array.isArray(doc.peers) ||
				!doc.peers.every((p: Peer) => typeof p?.alias === "string" && validAlias.test(p.alias))
			)
				throw new Error("Unsupported Pi Roam MCP Server store");
			this.peers = doc.peers;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
			this.peers = [];
		}
	}
	private start(p: Peer) {
		if (p.hash && p.tunnel && !this.tunnels.has(p.alias))
			this.tunnels.set(p.alias, new Tunnel(this.dir, p.alias, p.tunnel, () => this.url()));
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
		staged(this.file, `${JSON.stringify({ version: 1, peers })}\n`, (temp) => renameSync(temp, this.file));
		this.peers = peers;
	}
	// Promote only a fully staged credential. Keep the old inode until people.json commits:
	// refusal must neither strand a new secret nor break a working bearer or tunnel key.
	private install(next: Peer, path: string, temp: string) {
		const prior = lstatSync(path, { throwIfNoEntry: false });
		if (prior && !prior.isFile()) throw new Refused("Expected a regular credential file, not a symlink.");
		const backup = `${path}.${newToken(8)}`;
		if (prior) linkSync(path, backup);
		try {
			renameSync(temp, path);
		} catch (error) {
			if (prior) rmSync(backup);
			throw error;
		}
		try {
			this.commit(next);
		} catch (error) {
			if (prior) renameSync(backup, path);
			else rmSync(path);
			throw error;
		}
		if (prior) rmSync(backup);
	}
	private issue(p: Peer) {
		const token = `roam_mcp_${newToken()}`;
		const active = { ...p, hash: hashToken(token) };
		const path = this.authPath(p.alias);
		staged(path, `Bearer ${token}\n`, (temp) => this.install(active, path, temp));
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

	private serial<T>(work: () => Promise<T>) {
		const done = this.tail.then(work);
		this.tail = done.catch(() => {});
		return done;
	}

	private async retire(p: Peer, events: Events) {
		const next = { alias: p.alias, person: p.person, name: p.name, hash: null };
		try {
			if (p.hash !== null || p.tunnel) this.commit(next);
			events.revoke(p.person);
		} finally {
			// Don't leave the poller running while a failed native removal waits for its retry.
			await this.stop(p.alias);
		}
		rmSync(join(this.dir, `${p.alias}.key`), { force: true });
		rmSync(this.authPath(p.alias), { force: true });
		return next;
	}

	// PersonsRemoved is a repeatable, post-commit job. It can miss us while the plugin
	// is disabled, so reconcile on every activation before launching any saved poller.
	startup(context: Context, events: Events) {
		return this.serial(async () => {
			for (const p of this.peers) {
				if (p.hash === null || (await this.people.named({ person: p.person }, context)) === null)
					await this.retire(p, events);
				else this.start(p);
			}
		});
	}
	removed(persons: readonly PersonId[], events: Events) {
		return this.serial(async () => {
			for (const p of this.peers) if (persons.includes(p.person)) await this.retire(p, events);
		});
	}

	command(context: Context, events: Events, input?: JsonValue): Promise<JsonValue> {
		return this.serial(() => this.execute(context, events, input)).then(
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

	private async execute(context: Context, events: Events, input?: JsonValue): Promise<JsonValue> {
		if (!input || typeof input !== "object" || Array.isArray(input)) throw new Refused("Expected command arguments.");
		const { action, alias, name } = input;
		if (action === "activity") {
			let result: ReturnType<Activity["query"]> | { activity: ReturnType<Activity["recent"]> };
			try {
				result =
					input.query === undefined
						? { activity: this.activity.recent() }
						: this.activity.query(activityQuery(input.query));
			} catch {
				throw new Refused("Invalid activity query or unavailable private audit history.");
			}
			return {
				...result,
				activity: result.activity.map((row) => ({
					...row,
					alias: this.peers.find((p) => p.person === row.person)?.alias ?? row.person,
				})),
			};
		}
		const url = this.url();
		if (!url) throw new Refused("Pi is starting.");
		if (action === "status")
			return {
				url,
				peers: await Promise.all(
					this.peers.map(async (p) => ({
						...this.show(p),
						name: (await this.people.named({ person: p.person }, context))?.name ?? p.name,
						subscriptions: events.stats(p.person),
						health: (await this.tunnels.get(p.alias)?.status()) ?? null,
					})),
				),
			};
		if (typeof alias !== "string" || !validAlias.test(alias))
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
		if (action === "revoke") return this.show(await this.retire(prior, events));
		if (action === "untunnel") {
			const next = { ...prior };
			delete next.tunnel;
			this.commit(next);
			await this.stop(alias);
			rmSync(join(this.dir, `${alias}.key`), { force: true });
			return this.show(next);
		}
		if ((await this.people.named({ person: prior.person }, context)) === null)
			throw new Refused("This person was removed from Pi.");
		if (action === "rotate") {
			const next = this.issue(prior);
			await this.stop(alias);
			this.start(next);
			return { url, ...this.show(next) };
		}
		if (action === "tunnel" || action === "install-tunnel") {
			const id = input.id;
			if (typeof id !== "string" || !/^tunnel_[a-zA-Z0-9_-]{8,100}$/.test(id))
				throw new Refused("Expected a dedicated tunnel ID.");
			if (this.peers.some((p) => p.tunnel === id && p.alias !== alias))
				throw new Refused("Tunnel already connected to another persona.");
			if (prior.tunnel && prior.tunnel !== id) throw new Refused("Use untunnel before changing the tunnel ID.");
			// A 0.2 CLI already wrote the canonical key. New clients send only a staging nonce.
			const key = join(this.dir, `${alias}.key`);
			let stagedKey: string | undefined;
			if (action === "install-tunnel") {
				if (typeof input.stage !== "string" || !/^[a-f0-9]{32}$/.test(input.stage))
					throw new Refused("Invalid key staging ID.");
				stagedKey = join(this.dir, `${alias}.${input.stage}.key`);
			}
			if (!installed(this.dir, alias, stagedKey))
				throw new Refused("Check the local tunnel-client and private key file. Linux with setpriv required.");
			const next = { ...prior, tunnel: id };
			await this.stop(alias);
			try {
				// Closing the previous child can take seconds. The client may have timed out by now.
				if (stagedKey && !installed(this.dir, alias, stagedKey))
					throw new Refused("Staged key unavailable. Check status.");
				if (stagedKey) this.install(next, key, stagedKey);
				else this.commit(next);
			} catch (error) {
				this.start(prior);
				throw error;
			}
			this.start(next);
			return this.show(next);
		}
		throw new Refused("Unknown Pi Roam MCP Server command.");
	}
	async close() {
		await this.tail;
		await Promise.all([...this.tunnels.keys()].map((alias) => this.stop(alias)));
	}
}
