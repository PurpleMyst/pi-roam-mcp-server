// Outbound MCP Events: one signed POST, no ambient agent, proxy, redirects or alternate destinations.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import dns from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { EventError } from "./events-api.ts";

function endpointError(reason: string) {
	return new EventError(-32015, `Webhook callback failed: ${reason}`, { reason });
}

export function validSecret(value: unknown): value is string {
	if (typeof value !== "string" || !/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/.test(value)) return false;
	const key = Buffer.from(value.slice(6), "base64");
	return key.length >= 24 && key.length <= 64 && key.toString("base64") === value.slice(6);
}

/** A public DNS name over HTTPS on 443. Reject literals too (including URL's normalized numeric forms). */
export function callbackURL(raw: unknown): URL {
	if (
		typeof raw !== "string" ||
		raw.length > 2048 ||
		!/^https:\/\/[^/@?#]+(?:[/?]|$)/i.test(raw) ||
		/[\s\p{Cc}\\#]/u.test(raw)
	)
		throw endpointError("invalid_url");
	const url = URL.parse(raw);
	if (!url || url.href.length > 2048 || url.username || url.password || url.port || url.hostname.length > 253)
		throw endpointError("invalid_url");
	const host = url.hostname;
	if (
		isIP(host) ||
		!host.includes(".") ||
		/\.(localhost|local|internal)$/.test(host) ||
		!host.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
	)
		throw endpointError("blocked_address");
	return url;
}

// IANA special-use ranges. Accept IPv6 only in global unicast space (excludes IPv4-mapped addresses).
const blocked = new BlockList();
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const range of [
	"0.0.0.0/8",
	"10.0.0.0/8",
	"100.64.0.0/10",
	"127.0.0.0/8",
	"168.63.129.16/32",
	"169.254.0.0/16",
	"172.16.0.0/12",
	"192.0.0.0/24",
	"192.0.2.0/24",
	"192.88.99.0/24",
	"192.168.0.0/16",
	"198.18.0.0/15",
	"198.51.100.0/24",
	"203.0.113.0/24",
	"224.0.0.0/3",
	"2001::/23",
	"2001:db8::/32",
	"2002::/16",
	"3fff::/20",
]) {
	const [address, bits] = range.split("/");
	blocked.addSubnet(address, Number(bits), isIP(address) === 6 ? "ipv6" : "ipv4");
}
function isPublic(address: string) {
	if (isIP(address) === 4) return !blocked.check(address, "ipv4");
	return (
		isIP(address) === 6 &&
		!address.includes("%") &&
		globalV6.check(address, "ipv6") &&
		!blocked.check(address, "ipv6")
	);
}

async function checkEcho(response: IncomingMessage, challenge: string) {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of response) {
		size += chunk.length;
		if (size > 16 * 1024) throw endpointError("challenge_failed");
		chunks.push(chunk);
	}
	let echo: unknown;
	try {
		echo = JSON.parse(Buffer.concat(chunks).toString("utf8"))?.challenge;
	} catch {
		throw endpointError("challenge_failed");
	}
	const value = typeof echo === "string" ? Buffer.from(echo) : Buffer.alloc(0);
	const expected = Buffer.from(challenge);
	if (value.length !== expected.length || !timingSafeEqual(value, expected)) throw endpointError("challenge_failed");
}

type Destination = { id: string; url: string };
type Post = {
	target: Destination;
	eventId: string;
	body: Buffer;
	challenge?: string;
	attempt: number;
	cancel: AbortSignal;
	/** Called after TLS negotiation, immediately before sending any bytes of application data. */
	keys: () => Promise<string[]>;
};

async function post({ target, eventId, body, challenge, attempt, cancel, keys }: Post) {
	const url = callbackURL(target.url);
	const signal = AbortSignal.any([cancel, AbortSignal.timeout(10_000)]);
	signal.throwIfAborted();
	// lookup itself is not cancellable. Never use a late answer after timeout or revocation.
	const aborted = new Promise<never>((_, reject) =>
		signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
	);
	const records = await Promise.race([dns.lookup(url.hostname, { all: true, order: "ipv4first" }), aborted]);
	signal.throwIfAborted();
	if (!records.length) throw endpointError("network_error");
	if (records.some(({ address }) => !isPublic(address))) throw endpointError("blocked_address");
	const request = new Promise<number>((resolve, reject) => {
		// Dial a validated IP directly, but use the URL hostname for SNI, certificate verification and Host.
		const req = https.request(
			{
				method: "POST",
				agent: false,
				hostname: records[attempt % records.length].address,
				port: 443,
				servername: url.hostname,
				rejectUnauthorized: true,
				signal,
				path: url.pathname + url.search,
				headers: {
					Host: url.hostname,
					"Content-Type": "application/json",
					"Content-Length": body.length,
					"webhook-id": eventId,
					"X-MCP-Subscription-Id": target.id,
				},
			},
			(response) => {
				const status = response.statusCode ?? 0;
				if (challenge && status >= 200 && status < 300) {
					void checkEcho(response, challenge).then(() => resolve(status), reject);
				} else {
					response.destroy();
					resolve(status);
				}
			},
		);
		async function signAndSend() {
			const secrets = await keys();
			signal.throwIfAborted();
			if (!secrets.length) throw endpointError("cancelled");
			if (req.destroyed) throw endpointError("network_error");
			const time = String(Math.floor(Date.now() / 1000));
			const signatures = secrets.map((secret) => {
				const hmac = createHmac("sha256", Buffer.from(secret.slice(6), "base64"));
				const signature = hmac.update(`${eventId}.${time}.`).update(body).digest("base64");
				return `v1,${signature}`;
			});
			req.setHeader("webhook-timestamp", time);
			req.setHeader("webhook-signature", signatures.join(" "));
			req.end(body);
		}
		req.once("error", reject);
		req.once("socket", (socket) =>
			socket.once("secureConnect", () => {
				void signAndSend().catch((error) => {
					req.destroy();
					reject(error);
				});
			}),
		);
	});
	// Bound the entire exchange, including a stalled challenge response or an incomplete TLS close.
	return Promise.race([request, aborted]);
}

/** Successful challenge proofs are local to one server lifetime, principal, callback and key. */
export function verifier() {
	const verified = new Map<string, number>();
	return async (person: string, target: Destination, secret: string, cancel: AbortSignal) => {
		const cacheKey = createHash("sha256")
			.update(JSON.stringify([person, target.url, secret]))
			.digest("hex");
		if ((verified.get(cacheKey) ?? 0) > Date.now()) return;
		const challenge = randomBytes(32).toString("base64url");
		const body = Buffer.from(JSON.stringify({ type: "verification", challenge }));
		const eventId = `msg_${randomBytes(18).toString("base64url")}`;
		try {
			const status = await post({
				target,
				eventId,
				body,
				challenge,
				cancel,
				keys: async () => [secret],
				attempt: 0,
			});
			if (status < 200 || status >= 300)
				throw endpointError(status >= 300 && status < 400 ? "redirect" : "http_error");
		} catch (error) {
			// Node may surface an AbortError for either our deadline or an explicit cancellation.
			cancel.throwIfAborted();
			if (error instanceof EventError) throw error;
			throw endpointError(
				error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
					? "timeout"
					: "network_error",
			);
		}
		if (verified.size >= 64) verified.delete(verified.keys().next().value!);
		verified.set(cacheKey, Date.now() + 600_000);
	};
}

/** Exactly one attempt. The caller owns the persistent backoff and stable event ID. */
export async function deliver(
	target: Destination,
	event: { eventId: string },
	attempt: number,
	cancel: AbortSignal,
	keys: Post["keys"],
) {
	const body = Buffer.from(JSON.stringify(event));
	if (body.length > 256 * 1024) return "rejected";
	try {
		const status = await post({ target, eventId: event.eventId, body, attempt, cancel, keys });
		if (status >= 200 && status < 300) return "accepted";
		if (status === 410) return "gone";
		if (status >= 500 || status === 408 || status === 425 || status === 429) return "retry";
		return "rejected";
	} catch (error) {
		if (error instanceof EventError && error.data?.reason === "cancelled") return "cancelled";
		return error instanceof EventError && error.data?.reason === "blocked_address" ? "gone" : "retry";
	}
}
