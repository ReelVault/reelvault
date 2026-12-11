import { isIP } from "node:net";
import { serverConfig } from "@/config/server/server.config";
import { trimAndFilter } from "@/utils/array/array.utils";
import { unwrapIpv4Mapped } from "./url-guard.utils";

/**
 * Request header carrying the client IP resolved by `clientIpMiddleware`.
 * Any incoming value is discarded before the trusted one is stamped, so every
 * consumer that only sees `Headers` (rate limiter, admin audit, Better Auth's
 * limiter) can read it without re-deriving trust.
 */
export const CLIENT_IP_HEADER = "x-reelvault-client-ip";

export interface ResolveClientIpInput {
	/** TCP peer address of the connection (Bun `server.requestIP`). */
	remoteAddress: string | null | undefined;
	/** Raw `X-Forwarded-For` header value. */
	forwardedFor: string | null | undefined;
	/** Number of proxies in front of the server trusted to append `X-Forwarded-For`. */
	trustedProxyCount: number;
}

interface RequestIpSource {
	requestIP(request: Request): { address: string } | null;
}

/**
 * Normalizes a raw address to a bare IP string: strips brackets, unwraps
 * IPv4-mapped IPv6 (`::ffff:10.0.0.1` — what Bun reports on dual-stack
 * sockets) and rejects anything that is not a valid IP.
 */
export function normalizeIp(value: string | null | undefined): string | null {
	if (!value) return null;

	let ip = value.trim();
	if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);

	const mapped = unwrapIpv4Mapped(ip);
	if (mapped !== undefined && isIP(mapped) === 4) ip = mapped;

	return isIP(ip) ? ip : null;
}

/**
 * The key a rate limiter counts an address under. An IPv6 subscriber owns a
 * whole /64, so counting each address separately lets one client rotate
 * through 2^64 budgets: every IPv6 address maps to its /64 prefix instead.
 * An IPv4 address, or anything that is not a valid IP, is returned as it is.
 */
export function toRateLimitKey(ip: string): string {
	if (isIP(ip) !== 6) return ip;

	const [head = "", tail] = ip.split("::");
	const headGroups = head === "" ? [] : head.split(":");
	const tailGroups = tail === undefined || tail === "" ? [] : tail.split(":");
	const missing = tail === undefined ? 0 : 8 - headGroups.length - tailGroups.length;
	const groups = [...headGroups, ...Array.from({ length: missing }, () => "0"), ...tailGroups];

	return `${groups
		.slice(0, 4)
		.map((group) => Number.parseInt(group, 16).toString(16))
		.join(":")}::/64`;
}

/**
 * Reads the client IP the middleware stamped on the request.
 *
 * Only the stamped value is trusted — `X-Forwarded-For` and `X-Real-IP` are
 * client-controlled unless a trusted proxy rewrote them, and an audit trail
 * with an attacker-chosen IP is worse than none. Null when the middleware did
 * not run for the request.
 */
export function getStampedClientIp(headers: Headers | undefined): string | null {
	return headers?.get(CLIENT_IP_HEADER) ?? null;
}

const IPV6_LOOPBACK = "::1";
const IPV6_UNIQUE_LOCAL_MASK = 0xfe00;
const IPV6_UNIQUE_LOCAL_PREFIX = 0xfc00;
const IPV6_LINK_LOCAL_MASK = 0xffc0;
const IPV6_LINK_LOCAL_PREFIX = 0xfe80;

function isLocalIpv4(ip: string): boolean {
	const [first = 0, second = 0] = ip.split(".").map((part) => Number.parseInt(part, 10));

	return first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

/**
 * Whether a client address is loopback or private: 127/8, RFC 1918, `::1`,
 * unique-local `fc00::/7` or link-local `fe80::/10`. An address that does not
 * parse is not local.
 */
export function isLocalClientAddress(value: string | null | undefined): boolean {
	const ip = normalizeIp(value);
	if (ip === null) return false;

	if (isIP(ip) === 4) return isLocalIpv4(ip);
	if (ip === IPV6_LOOPBACK) return true;

	const leadingHextet = Number.parseInt(ip.split(":")[0] ?? "", 16);

	return (
		(leadingHextet & IPV6_UNIQUE_LOCAL_MASK) === IPV6_UNIQUE_LOCAL_PREFIX ||
		(leadingHextet & IPV6_LINK_LOCAL_MASK) === IPV6_LINK_LOCAL_PREFIX
	);
}

function isLoopbackAddress(ip: string): boolean {
	return ip === IPV6_LOOPBACK || (isIP(ip) === 4 && ip.startsWith("127."));
}

/**
 * Whether a client address is loopback: 127/8 or `::1`. An address that does
 * not parse is not loopback.
 */
export function isLoopbackClientAddress(value: string | null | undefined): boolean {
	const ip = normalizeIp(value);
	if (ip === null) return false;

	return isLoopbackAddress(ip);
}

/** The network an address belongs to: its IPv4 /24, or its IPv6 /64 as `toRateLimitKey` names it. */
function networkOf(ip: string): string {
	if (isIP(ip) !== 4) return toRateLimitKey(ip);

	return ip.split(".").slice(0, 3).join(".");
}

/**
 * Whether two client addresses sit on one network: the same IPv4 /24 or the same IPv6 /64, and any two loopback
 * addresses. An address that is unknown or does not parse is on no network, so it never matches.
 */
export function isSameNetwork(first: string | null | undefined, second: string | null | undefined): boolean {
	const a = normalizeIp(first);
	const b = normalizeIp(second);
	if (a === null || b === null) return false;
	if (isLoopbackAddress(a) && isLoopbackAddress(b)) return true;

	return isIP(a) === isIP(b) && networkOf(a) === networkOf(b);
}

/**
 * Resolves the real client IP from the socket peer and the trusted tail of
 * `X-Forwarded-For`.
 *
 * With `trustedProxyCount = N` the peer is proxy N and the last N-1 hops of
 * the header are the remaining proxies; the hop just before them is the
 * client as attested by the first trusted proxy. Everything further left was
 * written by the client itself and is never used. A chain shorter than the
 * configured proxy count means the request bypassed a proxy, so the peer
 * address is returned instead of a client-chosen value.
 */
export function resolveClientIp({ remoteAddress, forwardedFor, trustedProxyCount }: ResolveClientIpInput): string | null {
	const peer = normalizeIp(remoteAddress);
	if (trustedProxyCount <= 0 || !forwardedFor) return peer;

	const hops = trimAndFilter(forwardedFor.split(","));
	const clientIndex = hops.length - trustedProxyCount;
	if (clientIndex < 0) return peer;

	return normalizeIp(hops[clientIndex]) ?? peer;
}

/** Resolves the client IP of a live request using the configured proxy trust. */
export function resolveRequestClientIp(request: Request, server: RequestIpSource | null | undefined): string | null {
	return resolveClientIp({
		remoteAddress: server?.requestIP(request)?.address,
		forwardedFor: request.headers.get("x-forwarded-for"),
		trustedProxyCount: serverConfig.network.trustedProxyCount,
	});
}

/**
 * Reads the IP stamped by `clientIpMiddleware`, resolving it directly when the
 * middleware has not run for this request (isolated tests, ad-hoc apps).
 */
export function getRequestClientIp(request: Request, server: RequestIpSource | null | undefined): string | null {
	return request.headers.get(CLIENT_IP_HEADER) ?? resolveRequestClientIp(request, server);
}
