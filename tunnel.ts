import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { openTunnelHop } from "./tunnel-http.ts";

// Give the client only its API key path and a private socket. Never inherit provider credentials,
// an ambient proxy, another tunnel's configuration or its admin profile from the Pi process.
export function installed(dir: string, alias: string) {
	if (process.platform !== "linux") return false;
	try {
		const binary = join(dir, "tunnel-client");
		const info = lstatSync(binary);
		if (!info.isFile() || info.mode & 0o022) return false;
		accessSync("/usr/bin/setpriv", constants.X_OK);
		accessSync(binary, constants.X_OK);
		for (const field of ["key", "authorization"]) {
			const stat = lstatSync(join(dir, `${alias}.${field}`));
			if (!stat.isFile() || (stat.mode & 0o077) !== 0 || !stat.size) return false;
		}
		return true;
	} catch {
		return false;
	}
}

// One supervisor per connected identity. A native's close waits for its poller to stop before
// a new facet can own the same tunnel. Linux also ends the child if the Pi is killed abruptly.
export class Tunnel {
	private readonly abort = new AbortController();
	private readonly done: Promise<void>;
	private readonly healthFile: string;
	private child?: ChildProcess;
	private state = "starting";
	constructor(dir: string, alias: string, id: string, url: () => string | undefined) {
		this.healthFile = join(dir, `${alias}.health`);
		const signal = this.abort.signal;
		const run = async () => {
			let backoff = 1000;
			while (!signal.aborted) {
				const target = url();
				if (!target) {
					await delay(250, undefined, { signal });
					continue;
				}
				const started = Date.now();
				if (!installed(dir, alias)) this.state = "check key and client files";
				else
					try {
						rmSync(this.healthFile, { force: true });
						const authorization = readFileSync(join(dir, `${alias}.authorization`), "utf8").trim();
						await using hop = await openTunnelHop(target, authorization);
						if (signal.aborted) return;
						const child = spawn(
							"/usr/bin/setpriv",
							[
								"--pdeathsig",
								"KILL",
								"--",
								join(dir, "tunnel-client"),
								"run",
								"--control-plane.tunnel-id",
								id,
								"--control-plane.api-key",
								`file:${join(dir, `${alias}.key`)}`,
								"--health.listen-addr",
								"127.0.0.1:0",
								"--health.url-file",
								this.healthFile,
								"--mcp.server-url",
								hop.binding,
								"--mcp.oauth-discovery",
								"disabled",
							],
							{ cwd: dir, env: { HOME: dir, PATH: "/usr/bin:/bin" }, stdio: "ignore" },
						);
						this.child = child;
						this.state = "starting";
						await new Promise<void>((resolve) => {
							child.on("error", () => {
								this.state = "spawn failure";
							});
							child.once("close", (code, why) => {
								this.state = `exited: ${why ?? code}`;
								resolve();
							});
						});
						this.child = undefined;
					} catch {
						this.state = "startup failure";
					}
				if (Date.now() - started > 60000) backoff = 1000;
				if (!signal.aborted) await delay(backoff, undefined, { signal });
				backoff = Math.min(backoff * 2, 60000);
			}
		};
		this.done = run().catch(() => {
			if (!signal.aborted) this.state = "stopped";
		});
	}
	async close() {
		this.abort.abort();
		const child = this.child;
		const guard = setTimeout(() => child?.kill("SIGKILL"), 3000).unref();
		try {
			child?.kill("SIGTERM");
			await this.done;
		} finally {
			clearTimeout(guard);
			rmSync(this.healthFile, { force: true });
		}
	}
	async status() {
		if (this.child)
			try {
				const health = readFileSync(this.healthFile, "utf8").trim();
				if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(health)) throw new Error();
				const opts = { signal: AbortSignal.timeout(1800), redirect: "error" as const };
				const [ready, control] = await Promise.all([
					fetch(`${health}/readyz`, opts),
					fetch(`${health}/health/control-plane`, opts),
				]);
				await ready.body?.cancel();
				const reply = (await control.json()) as { status?: string; details?: { last_success?: string } };
				const poll = reply.details?.last_success;
				const lastPoll = typeof poll === "string" && Number.isFinite(Date.parse(poll)) ? poll : null;
				const online =
					ready.ok &&
					control.ok &&
					reply.status === "ok" &&
					lastPoll !== null &&
					Date.now() - Date.parse(lastPoll) < 120000;
				return { state: online ? "online" : ready.ok ? "waiting for poll" : "not ready", lastPoll };
			} catch {
				/* No health endpoint yet, or it is restarting. */
			}
		return { state: this.state, lastPoll: null };
	}
}
