import { once } from "node:events";
import { mkdtempSync, rmdirSync } from "node:fs";
import { createServer, type OutgoingHttpHeaders, request, validateHeaderValue } from "node:http";
import { join } from "node:path";

// The tunnel client applies caller headers AFTER its static headers. An upstream Origin
// can therefore trip Pi's browser checks, and an upstream Authorization can replace ours.
// Terminate that HTTP hop in an owner-only directory. Only the JSON-RPC payload and
// MCP framing travel on to Pi, under this tunnel's fixed identity and route.
export async function openTunnelHop(target: string, authorization: string) {
	const url = new URL(target);
	if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !authorization) throw new Error("Invalid Pi target");
	validateHeaderValue("authorization", authorization);
	const server = createServer((incoming, outgoing) => {
		if (incoming.url !== "/mcp" || incoming.method !== "POST") {
			incoming.resume();
			if (incoming.url === "/mcp") outgoing.writeHead(405, { Allow: "POST" }).end();
			else outgoing.writeHead(404).end();
			return;
		}
		const encoding = incoming.headers["content-encoding"];
		if (encoding !== undefined && encoding.toLowerCase() !== "identity") {
			incoming.resume();
			outgoing.writeHead(415).end();
			return;
		}
		const headers: OutgoingHttpHeaders = { authorization };
		// Node's HTTP parser already rejects invalid, duplicated or conflicting lengths.
		for (const name of ["content-length", "content-type", "mcp-protocol-version", "mcp-method", "mcp-name"]) {
			const value = incoming.headers[name];
			if (value !== undefined) headers[name] = value;
		}
		const local = request(url, { method: "POST", headers, agent: false }, (reply) => {
			const type = reply.headers["content-type"];
			if (type) outgoing.setHeader("Content-Type", type);
			outgoing.writeHead(reply.statusCode ?? 502, { "Cache-Control": "no-store" });
			reply.on("error", () => outgoing.destroy());
			reply.pipe(outgoing);
		});
		local.on("error", () => {
			if (outgoing.headersSent) outgoing.destroy();
			else outgoing.writeHead(502).end();
		});
		incoming.on("error", () => local.destroy());
		outgoing.on("close", () => local.destroy());
		incoming.pipe(local);
	});
	// Linux mkdtemp creates a 0700 directory. Keep the path short even with a long Pi data path.
	const dir = mkdtempSync("/tmp/pi-mcp-");
	const socket = join(dir, "mcp.sock");
	try {
		server.listen(socket);
		await once(server, "listening");
	} catch (error) {
		rmdirSync(dir);
		throw error;
	}
	return {
		binding: `channel=main,url=http://localhost/mcp,unix-socket=${socket}`,
		async [Symbol.asyncDispose]() {
			const closed = server[Symbol.asyncDispose]();
			server.closeAllConnections();
			await closed;
			rmdirSync(dir);
		},
	};
}
