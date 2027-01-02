// Local owner commands, NOT available over MCP. One line on the Pi's own Unix socket.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	accessSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	type Stats,
	statSync,
} from "node:fs";
import { connect } from "node:net";
import { isAbsolute, join } from "node:path";
import type { ActivityQuery, ActivityRow } from "./activity.ts";

export function privateDirectory(info: Stats) {
	return (
		info.isDirectory() &&
		(process.platform === "win32" || (info.uid === process.getuid?.() && (info.mode & 0o777) === 0o700))
	);
}

// Match Pi Roam 1.11 local-socket's byte limit and canonical short link. Only use the running
// Pi's link; do not repair directories or trust a socket in another user's runtime folder.
function socketAddress(dir: string) {
	const max = process.platform === "linux" || process.platform === "android" ? 108 : 103;
	const path = join(dir, "server.sock");
	if (Buffer.byteLength(path) <= max) return path;
	const data = realpathSync(dir);
	const direct = join(data, "server.sock");
	if (Buffer.byteLength(direct) <= max) return direct;
	const runtime =
		process.platform === "darwin"
			? execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim()
			: process.env.XDG_RUNTIME_DIR;
	if (!runtime || !isAbsolute(runtime))
		throw new Error("Long socket path. Set XDG_RUNTIME_DIR to the private folder used by Pi.");
	const folder = join(runtime, "pi");
	const link = join(folder, createHash("sha256").update(data).digest("hex").slice(0, 16));
	const { uid, mode } = statSync(runtime);
	if (
		uid !== process.getuid?.() ||
		(mode & 0o077) !== 0 ||
		!privateDirectory(lstatSync(folder)) ||
		readlinkSync(link) !== data
	)
		throw new Error("Cannot verify Pi's private short socket link. Check the Pi directory and runtime folder.");
	return join(link, "server.sock");
}

// Shared by the owner CLI before staging a key and the server before accepting one.
export function privateFile(info: Stats) {
	return (
		info.isFile() &&
		info.nlink === 1 &&
		info.size > 0 &&
		info.uid === process.getuid?.() &&
		((info.mode & 0o777) === 0o600 || (info.mode & 0o777) === 0o400)
	);
}

export function credential(path: string, maxBytes: number) {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = fstatSync(fd);
		if (!privateFile(info) || info.size > maxBytes) throw new Error("Use a regular private credential file (0600).");
		return readFileSync(fd, "utf8").trim();
	} finally {
		closeSync(fd);
	}
}

export function checkTunnel(dir: string, alias: string) {
	if (process.platform !== "linux") throw new Error("Managed tunnels require Linux with /usr/bin/setpriv.");
	if (!privateDirectory(lstatSync(dir))) throw new Error("Use an owned, private roam-mcp directory (chmod 700).");
	try {
		accessSync("/usr/bin/setpriv", constants.X_OK);
	} catch {
		throw new Error("Managed tunnels need executable /usr/bin/setpriv (util-linux).");
	}
	const binary = join(dir, "tunnel-client");
	try {
		const info = lstatSync(binary);
		if (!info.isFile() || info.mode & 0o022) throw new Error();
		accessSync(binary, constants.X_OK);
	} catch {
		throw new Error(`Install a trusted executable tunnel-client in ${dir} (not group- or world-writable).`);
	}
	const auth = lstatSync(join(dir, `${alias}.authorization`), { throwIfNoEntry: false });
	if (!auth || !privateFile(auth))
		throw new Error("Check the persona's private Authorization file (regular file, chmod 600).");
}

type Connection = {
	alias: string;
	person: string;
	name: string;
	enabled: boolean;
	authorizationFile: string | null;
	tunnel: string | null;
	health?: { state: string; lastPoll: string | null } | null;
	subscriptions?: { active: number; mentions?: number; nextExpiry: number | null };
};
type History = {
	activity: (ActivityRow & { alias?: string })[];
	coverage?: { oldest: string | null; newest: string | null };
	more?: boolean;
	next_before?: string;
	cursor_expired?: boolean;
	rejected?: { hour: string; invalid_request: number; unknown_tool: number; rate_limited: number }[];
};
type Status = { url: string; peers: Connection[] };
type Issued = Connection & { url: string; authorizationFile: string };
export function control(dir: string, args: { action: "status" }): Promise<Status>;
export function control(dir: string, args: { action: "activity"; query?: ActivityQuery }): Promise<History>;
export function control(
	dir: string,
	args: { action: "create" | "rotate"; alias: string; name?: string },
): Promise<Issued>;
export function control(dir: string, args: Record<string, unknown>): Promise<Connection | Status | History>;
export function control(dir: string, args: Record<string, unknown>): Promise<Connection | Status | History> {
	return new Promise((resolve, reject) => {
		const socket = connect(socketAddress(dir));
		socket.setTimeout(30000, () => socket.destroy(new Error("Control timed out. Check status before retrying.")));
		socket.once("error", reject);
		let result = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => {
			result += chunk;
			if (result.length > 1024 * 1024) socket.destroy(new Error("Oversized control reply."));
		});
		socket.once("end", () => {
			try {
				const reply = JSON.parse(result);
				if (reply.kind === "starting" || reply.kind === "running")
					throw new Error("Pi is starting. Retry shortly.");
				if (reply.kind === "unknown")
					throw new Error("Pi Roam MCP Server is not active on this Pi. Check plugin list.");
				if (reply.kind !== "answer")
					throw new Error("No answer from Pi Roam MCP Server. Is Pi running? Check status.");
				if (!reply.value.ok) throw new Error(reply.value.error);
				resolve(reply.value.data);
			} catch (err) {
				reject(err);
			}
		});
		socket.write(`${JSON.stringify({ kind: "command", name: "roam-mcp", args })}\n`);
	});
}
