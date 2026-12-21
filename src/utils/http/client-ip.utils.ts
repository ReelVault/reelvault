import { isIP } from "node:net";

import { serverConfig } from "@/config/server/server.config";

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

/** Mirrors `String.prototype.trim`'s whitespace set, checked inline so trimming needs no copy. */
function isTrimCode(code: number): boolean {
	if (code >= 0x2000 && code <= 0x200a) return true;

	switch (code) {
		case 0x09:
		case 0x0a:
		case 0x0b:
		case 0x0c:
		case 0x0d:
		case 0x20:
		case 0xa0:
		case 0x1680:
		case 0x2028:
		case 0x2029:
		case 0x202f:
		case 0x205f:
		case 0x3000:
		case 0xfeff:
			return true;
		default:
			return false;
	}
}

function trimmedStart(value: string, start: number, end: number): number {
	let index = start;
	while (index < end && isTrimCode(value.charCodeAt(index))) index++;
	return index;
}

function trimmedEnd(value: string, start: number, end: number): number {
	let index = end;
	while (index > start && isTrimCode(value.charCodeAt(index - 1))) index--;
	return index;
}

/**
 * Whether the range is a dotted IPv4 literal, with the same acceptance as
 * `isIP`: four 1–3 digit octets, each at most 255, no leading zero unless the
 * octet is exactly "0".
 */
function isIpv4Range(value: string, start: number, end: number): boolean {
	let octets = 0;
	let octetValue = 0;
	let octetDigits = 0;
	let octetLeadingZero = false;
	for (let index = start; index < end; index++) {
		const code = value.charCodeAt(index);
		if (code === 46) {
			if (octetDigits === 0 || octetValue > 255 || (octetDigits > 1 && octetLeadingZero)) return false;
			octets++;
			octetValue = 0;
			octetDigits = 0;
			octetLeadingZero = false;
			continue;
		}
		if (code < 48 || code > 57) return false;
		if (octetDigits === 0) octetLeadingZero = code === 48;
		octetDigits++;
		if (octetDigits > 3) return false;
		octetValue = octetValue * 10 + (code - 48);
	}

	return octets === 3 && octetDigits > 0 && octetValue <= 255 && !(octetDigits > 1 && octetLeadingZero);
}

/** Whether the range starts with `::ffff:` in either case (the IPv4-mapped prefix). */
function hasIpv4MappedPrefix(value: string, start: number, end: number): boolean {
	if (end - start < 14) return false;
	return (
		value.charCodeAt(start) === 58 &&
		value.charCodeAt(start + 1) === 58 &&
		(value.charCodeAt(start + 2) === 102 || value.charCodeAt(start + 2) === 70) &&
		(value.charCodeAt(start + 3) === 102 || value.charCodeAt(start + 3) === 70) &&
		(value.charCodeAt(start + 4) === 102 || value.charCodeAt(start + 4) === 70) &&
		(value.charCodeAt(start + 5) === 102 || value.charCodeAt(start + 5) === 70) &&
		value.charCodeAt(start + 6) === 58
	);
}

/** Normalizes the range `[start, end)` of `value` — see `normalizeIp`. The range is sliced once, for the result. */
function normalizeIpRange(value: string, startInput: number, endInput: number): string | null {
	let start = trimmedStart(value, startInput, endInput);
	let end = trimmedEnd(value, start, endInput);
	if (start >= end) return null;

	if (value.charCodeAt(start) === 91 && value.charCodeAt(end - 1) === 93) {
		start++;
		end--;
		if (start >= end) return null;
	}

	if (hasIpv4MappedPrefix(value, start, end) && isIpv4Range(value, start + 7, end)) return value.slice(start + 7, end);
	if (isIpv4Range(value, start, end)) return start === 0 && end === value.length ? value : value.slice(start, end);

	const candidate = start === 0 && end === value.length ? value : value.slice(start, end);
	return isIP(candidate) === 0 ? null : candidate;
}

/**
 * Normalizes a raw address to a bare IP string: strips brackets, unwraps
 * IPv4-mapped IPv6 (`::ffff:10.0.0.1` — what Bun reports on dual-stack
 * sockets) and rejects anything that is not a valid IP.
 */
export function normalizeIp(value: string | null | undefined): string | null {
	if (!value) return null;

	return normalizeIpRange(value, 0, value.length);
}

function hexDigitValue(code: number): number {
	if (code >= 48 && code <= 57) return code - 48;
	if (code >= 97 && code <= 102) return code - 87;
	if (code >= 65 && code <= 70) return code - 55;
	return -1;
}

/** Reads the hex run at `start`, packing next index (bits 20+), digit count (bits 16+) and value (low 16 bits); -1 when the run is empty or over 4 digits. */
function readHextet(ip: string, start: number): number {
	let value = 0;
	let digits = 0;
	let index = start;
	while (index < ip.length) {
		const digit = hexDigitValue(ip.charCodeAt(index));
		if (digit < 0) break;
		value = value * 16 + digit;
		digits++;
		index++;
		if (digits > 4) return -1;
	}
	if (digits === 0) return -1;

	return (index << 20) | (digits << 16) | value;
}

function storeHextet(first: number[], post: number[], value: number, specified: number, compressionPosition: number): void {
	if (compressionPosition === -1) {
		if (specified < 4) first[specified] = value;
		return;
	}
	const postIndex = specified - compressionPosition;
	if (postIndex < 3) post[postIndex] = value;
}

/** Packs a delimiter step: done flag (bit 28), compression position + 1 (bits 20–27), next index (low 20 bits); -1 when the delimiter is invalid. */
function advancePastDelimiter(ip: string, specified: number, compressionPosition: number, index: number): number {
	let nextCompressionPosition = compressionPosition;
	let nextIndex = index;
	let done = false;
	if (index + 1 < ip.length && ip.charCodeAt(index + 1) === 58) {
		if (compressionPosition !== -1) return -1;
		nextCompressionPosition = specified;
		nextIndex = index + 2;
		done = nextIndex === ip.length;
	} else {
		nextIndex = index + 1;
		if (nextIndex === ip.length) return -1;
	}

	return ((done ? 1 : 0) << 28) | ((nextCompressionPosition + 1) << 20) | nextIndex;
}

function buildIpv6RateLimitKey(first: number[], post: number[], specified: number, compressionPosition: number): string | null {
	if (compressionPosition === -1 && specified !== 8) return null;
	if (compressionPosition !== -1 && specified > 7) return null;
	if (compressionPosition === -1) {
		return `${(first[0] ?? 0).toString(16)}:${(first[1] ?? 0).toString(16)}:${(first[2] ?? 0).toString(16)}:${(first[3] ?? 0).toString(16)}::/64`;
	}
	const afterCompression = compressionPosition + (8 - specified);
	for (let postIndex = 0; postIndex < post.length; postIndex++) {
		const position = afterCompression + postIndex;
		if (position < 4) first[position] = post[postIndex] ?? 0;
	}
	return `${(first[0] ?? 0).toString(16)}:${(first[1] ?? 0).toString(16)}:${(first[2] ?? 0).toString(16)}:${(first[3] ?? 0).toString(16)}::/64`;
}

/**
 * The /64 key for a plain-hextet IPv6 literal (no embedded IPv4 or zone id),
 * or null for anything else — the caller then runs the legacy split form,
 * which also re-checks `isIP`, so declined shapes keep their exact result.
 */
function scanIpv6RateLimitKey(ip: string): string | null {
	if (ip.length === 0 || ip.length > 39) return null;

	const first = [0, 0, 0, 0];
	const post = [0, 0, 0];
	let specified = 0;
	let compressionPosition = -1;
	let index = 0;
	if (ip.charCodeAt(0) === 58 && ip.charCodeAt(1) === 58) {
		compressionPosition = 0;
		index = 2;
	}
	while (index < ip.length) {
		const packed = readHextet(ip, index);
		if (packed < 0) return null;
		storeHextet(first, post, packed & 0xffff, specified, compressionPosition);
		specified++;
		if (specified > 8) return null;
		index = packed >> 20;
		if (index === ip.length) break;
		if (ip.charCodeAt(index) !== 58) return null;
		const step = advancePastDelimiter(ip, specified, compressionPosition, index);
		if (step < 0) return null;
		compressionPosition = ((step >> 20) & 0xff) - 1;
		index = step & 0xfffff;
		if (step >> 28 !== 0) break;
	}

	return buildIpv6RateLimitKey(first, post, specified, compressionPosition);
}

/**
 * Single-entry memo of the last IPv6 rate-limit key (cast-token precedent):
 * `toRateLimitKey` is a pure function of its input, so an identical input string
 * always yields the cached key, and any other input replaces the entry.
 */
let cachedRateLimitIp: string | null = null;
let cachedRateLimitKey = "";

/**
 * The key a rate limiter counts an address under. An IPv6 subscriber owns a
 * whole /64, so counting each address separately lets one client rotate
 * through 2^64 budgets: every IPv6 address maps to its /64 prefix instead.
 * An IPv4 address, or anything that is not a valid IP, is returned as it is.
 */
export function toRateLimitKey(ip: string): string {
	// A plain IPv6 literal's first separator is a colon; a dotted IPv4 (or a
	// string with no separator) goes straight to the `isIP` check below.
	// A dot first can never be a plain IPv6 literal either: an embedded IPv4
	// tail follows its preceding colon, so `isIP` cannot return 6 here.
	let firstSeparator = 0;
	while (firstSeparator < ip.length) {
		const code = ip.charCodeAt(firstSeparator);
		if (code === 58 || code === 46) break;
		firstSeparator++;
	}
	if (firstSeparator < ip.length && ip.charCodeAt(firstSeparator) === 46) return ip;
	if (firstSeparator < ip.length && ip.charCodeAt(firstSeparator) === 58) {
		if (ip === cachedRateLimitIp) return cachedRateLimitKey;
		const fast = scanIpv6RateLimitKey(ip);
		if (fast !== null) {
			cachedRateLimitIp = ip;
			cachedRateLimitKey = fast;
			return fast;
		}
	}
	if (isIP(ip) !== 6) return ip;

	const [head = "", tail] = ip.split("::");
	const headGroups = head === "" ? [] : head.split(":");
	const tailGroups = tail === undefined || tail === "" ? [] : tail.split(":");
	const missing = tail === undefined ? 0 : 8 - headGroups.length - tailGroups.length;
	const groups = [...headGroups, ...Array.from({ length: missing }, () => "0"), ...tailGroups];

	const key = `${groups
		.slice(0, 4)
		.map((group) => Number.parseInt(group, 16).toString(16))
		.join(":")}::/64`;
	cachedRateLimitIp = ip;
	cachedRateLimitKey = key;

	return key;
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

	return (
		first === 127 ||
		first === 10 ||
		(first === 172 && second >= 16 && second <= 31) ||
		(first === 192 && second === 168) ||
		// Link-local (RFC 3927) is the IPv4 twin of fe80::/10.
		(first === 169 && second === 254) ||
		// Shared address space (RFC 6598): carrier NAT and Tailscale-style VPNs.
		(first === 100 && second >= 64 && second <= 127)
	);
}

/** Whether an already normalized address is loopback or private (see `isLocalClientAddress`). */
function isLocalAddress(ip: string): boolean {
	if (isIP(ip) === 4) return isLocalIpv4(ip);
	if (ip === IPV6_LOOPBACK) return true;

	const leadingHextet = Number.parseInt(ip.split(":")[0] ?? "", 16);

	return (
		(leadingHextet & IPV6_UNIQUE_LOCAL_MASK) === IPV6_UNIQUE_LOCAL_PREFIX ||
		(leadingHextet & IPV6_LINK_LOCAL_MASK) === IPV6_LINK_LOCAL_PREFIX
	);
}

/**
 * Whether a client address is on the local network: 127/8, RFC 1918, IPv4
 * link-local 169.254/16, shared address space 100.64/10, `::1`, unique-local
 * `fc00::/7` or link-local `fe80::/10`. This is the one LAN definition shared by
 * proxy trust, discovery, origin trust and quality profiles. An address that
 * does not parse is not local.
 */
export function isLocalClientAddress(value: string | null | undefined): boolean {
	const ip = normalizeIp(value);

	return ip !== null && isLocalAddress(ip);
}

/** Whether an already normalized address is loopback: 127/8 or `::1`. */
export function isLoopbackAddress(ip: string): boolean {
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

/**
 * Whether a raw `X-Forwarded-For` chain names only loopback hops: true when it
 * is absent or empty, false as soon as one hop is not a loopback address (an
 * unparseable hop counts as not loopback). Used where a forwarded chain must
 * not be able to stand in for a direct loopback connection.
 */
export function isLoopbackOnlyForwardedChain(forwardedFor: string | null | undefined): boolean {
	if (!forwardedFor) return true;

	for (const hop of forwardedFor.split(",")) {
		const trimmed = hop.trim();
		if (trimmed.length > 0 && !isLoopbackClientAddress(trimmed)) return false;
	}

	return true;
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
 * The hop attested by the trusted proxies, scanned from the right: skip the
 * last `trustedProxyCount - 1` non-empty hops, then take the next one. Null
 * when the chain holds fewer non-empty hops than the trusted count, or when
 * the attested hop is not an IP — both fall back to the peer.
 */
function forwardedHop(forwardedFor: string, trustedProxyCount: number): string | null {
	let skips = trustedProxyCount - 1;
	let segmentEnd = forwardedFor.length;
	while (segmentEnd > 0) {
		let segmentStart = segmentEnd;
		while (segmentStart > 0 && forwardedFor.charCodeAt(segmentStart - 1) !== 44) segmentStart--;
		const start = trimmedStart(forwardedFor, segmentStart, segmentEnd);
		const end = trimmedEnd(forwardedFor, start, segmentEnd);
		if (start < end) {
			if (skips === 0) return normalizeIpRange(forwardedFor, start, end);
			skips--;
		}
		segmentEnd = segmentStart - 1;
	}

	return null;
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
 *
 * The chain is only read when the peer itself is on the local network (see
 * `isLocalClientAddress`): from any other peer the header is client-controlled
 * (a direct internet client could otherwise pick its own address), so the peer
 * is returned unchanged.
 */
export function resolveClientIp({ remoteAddress, forwardedFor, trustedProxyCount }: ResolveClientIpInput): string | null {
	const peer = normalizeIp(remoteAddress);
	if (trustedProxyCount <= 0 || !forwardedFor || peer === null || !isLocalAddress(peer)) return peer;

	return forwardedHop(forwardedFor, trustedProxyCount) ?? peer;
}

/** Resolves the client IP of a live request using the configured proxy trust. */
export function resolveRequestClientIp(request: Request, server: RequestIpSource | null | undefined): string | null {
	// `resolveClientIp` discards the forwarded chain when no proxy is trusted,
	// so the header is only read when it can be used.
	const trustedProxyCount = serverConfig.network.trustedProxyCount;

	return resolveClientIp({
		remoteAddress: server?.requestIP(request)?.address,
		forwardedFor: trustedProxyCount > 0 ? request.headers.get("x-forwarded-for") : null,
		trustedProxyCount,
	});
}

/**
 * Reads the IP stamped by `clientIpMiddleware`, resolving it directly when the
 * middleware has not run for this request (isolated tests, ad-hoc apps).
 */
export function getRequestClientIp(request: Request, server: RequestIpSource | null | undefined): string | null {
	return request.headers.get(CLIENT_IP_HEADER) ?? resolveRequestClientIp(request, server);
}
