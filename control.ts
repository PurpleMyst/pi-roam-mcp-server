// Client for the local owner command, NOT available over MCP. One line on the Pi's own Unix socket.
import { connect } from "node:net";
import { join } from "node:path";

type Connection = {
	alias: string;
	person: string;
	name: string;
	enabled: boolean;
	authorizationFile: string | null;
	tunnel: string | null;
	health?: { state: string; lastPoll: string | null } | null;
};
type History = { activity: { person: string; operation: string; ok: boolean; at: string }[] };
type Status = { url: string; peers: Connection[] };
type Issued = Connection & { url: string; authorizationFile: string };
export function control(dir: string, args: { action: "status" }): Promise<Status>;
export function control(dir: string, args: { action: "activity" }): Promise<History>;
export function control(
	dir: string,
	args: { action: "create" | "rotate"; alias: string; name?: string },
): Promise<Issued>;
export function control(dir: string, args: Record<string, unknown>): Promise<Connection | Status | History>;
export function control(dir: string, args: Record<string, unknown>): Promise<Connection | Status | History> {
	return new Promise((resolve, reject) => {
		const socket = connect(join(dir, "server.sock"));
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
