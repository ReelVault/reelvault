import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import { withTimeout } from "@/utils/async/promise.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { DomainError } from "@/utils/errors/domain.errors";

const IPV4_MAPPED_IPV6_REGEX = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/;
const IPV6_ZONE_ID_REGEX = /^%.*$/;

/** The IPv4 address embedded in an IPv4-mapped IPv6 literal (`::ffff:10.0.0.1`), or undefined for any other address. */
export function unwrapIpv4Mapped(ip: string): string | undefined {
	return IPV4_MAPPED_IPV6_REGEX.exec(ip.toLowerCase())?.[1];
}

// ─── CIDR-based IPv4 classification ──────────────────────────────────────────

interface Ipv4Range {
	/** Precomputed network/mask pair — classification must not re-shift per call. */
	network: number;
	mask: number;
}

function ipv4ToInt(ip: string): number {
	const parts = ip.split(".").map((part) => Number.parseInt(part, 10));
	const [a = 0, b = 0, c = 0, d = 0] = parts;

	return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

function parseIpv4Range(cidr: string): Ipv4Range {
	const [base, bitsText] = cidr.split("/");
	const parsedBase = ipv4ToInt(base ?? "0.0.0.0");
	const bits = Number.parseInt(bitsText ?? "32", 10);
	const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;

	return { network: (parsedBase & mask) >>> 0, mask };
}

// RFC1918 + loopback + link-local + CGNAT + documentation/benchmark/multicast/reserved.
const NON_PUBLIC_IPV4_RANGES = [
	"0.0.0.0/8",
	"10.0.0.0/8",
	"100.64.0.0/10",
	"127.0.0.0/8",
	"169.254.0.0/16",
	"172.16.0.0/12",
	"192.0.0.0/24",
	"192.0.2.0/24",
	"192.88.99.0/24",
	"192.168.0.0/16",
	"198.18.0.0/15",
	"198.51.100.0/24",
	"203.0.113.0/24",
	"224.0.0.0/4",
	"240.0.0.0/4",
].map((item) => parseIpv4Range(item));

function isPublicIpv4(ip: string): boolean {
	const value = ipv4ToInt(ip);
	for (const range of NON_PUBLIC_IPV4_RANGES) {
		// Both sides must be unsigned — the sign bit is set for 128.0.0.0+.
		if ((value & range.mask) >>> 0 === range.network) return false;
	}

	return true;
}

/**
 * Only global-unicast IPv6 (`2000::/3`) is allowed. That rejects loopback,
 * unspecified, unique-local (`fc00::/7`), link-local (`fe80::/10`), multicast
 * and IPv4-mapped forms (handled via the embedded IPv4).
 */
function isPublicIpv6(ip: string): boolean {
	const normalized = ip.toLowerCase();
	if (normalized.includes("%")) return false;

	const mapped = unwrapIpv4Mapped(normalized);
	if (mapped !== undefined) return isPublicIpv4(mapped);

	// Special-purpose ranges that sit INSIDE the global-unicast 2000::/3 block and
	// therefore need explicit rejection: documentation, 6to4 (2002::/16 — embeds
	// an IPv4 literal such as 127.0.0.1 / 169.254.169.254), Teredo (2001::/32),
	// benchmarking (2001:2::/48) and the 3fff::/20 + 5f00::/16 allocations.
	if (normalized.startsWith("2001:db8")) return false;

	if (normalized.startsWith("2002:")) return false;

	if (normalized.startsWith("2001:2:")) return false;

	if (normalized.startsWith("3fff:")) return false;

	if (normalized.startsWith("5f00:")) return false;

	const groups = normalized.split(":");
	const first = Number.parseInt(groups[0] ?? "0", 16);
	// Teredo 2001::/32 — first hextet 0x2001, second hextet 0x0000.
	if (first === 0x2001) {
		const secondText = groups[1] ?? "";
		const second = secondText === "" ? 0 : Number.parseInt(secondText, 16);
		if (second === 0) return false;
	}

	return first >= 0x2000 && first <= 0x3fff;
}

// ─── Public API ──────────────────────────────────────────────────────────────

/** Classifies an IP address string as a public (globally routable) address. */
export function isPublicAddress(ip: string): boolean {
	const family = isIP(ip);
	if (family === 4) return isPublicIpv4(ip);

	if (family === 6) return isPublicIpv6(ip);

	return false;
}

/**
 * SSRF guard for outbound fetches driven by user/provider-supplied URLs.
 * A URL qualifies only when its scheme is allowed AND every address the
 * hostname resolves to is globally routable — private ranges, loopback,
 * link-local and DNS-rebinding-style mappings are rejected before any
 * request is made.
 */
function isPublicIp(address: string): boolean {
	// Resolved addresses may carry a zone id; strip it, then delegate to the
	// single public-IP classifier so DNS validation and origin trust agree.
	const ip = address.toLowerCase().replace(IPV6_ZONE_ID_REGEX, "");

	return isPublicAddress(ip);
}

interface ResolvedTarget {
	url: URL;
	/** Every vetted address, IPv4 first as before; a dead record must not sink the request while siblings stand. */
	addresses: string[];
}

/** Bracketed IPv6 literals are valid URL hostnames but not valid lookup names. */
const BRACKET_WRAP = /^\[|\]$/g;

function normalizeHostname(hostname: string): string {
	return hostname.toLowerCase().replaceAll(BRACKET_WRAP, "");
}

export interface GuardedFetchOptions extends RequestInit {
	/** Schemes allowed on every hop. Defaults to https only. */
	allowedProtocols?: readonly string[] | undefined;
	/** Redirect hops followed after re-validating each target. Defaults to 4. */
	maxRedirects?: number | undefined;
	/**
	 * Extra header names replayed on cross-origin redirect hops, on top of the
	 * safe defaults (`accept`, `accept-language`, `content-type`). Every other
	 * header — credentials and custom auth headers alike — stays on the first
	 * origin. Name a header here only when the redirect target must receive it.
	 */
	crossOriginHeaders?: readonly string[] | undefined;
	/**
	 * Extra per-host check (e.g. an allowlist) applied to the normalized
	 * hostname before DNS resolution. Receives the parsed URL too, so a caller
	 * can constrain its scheme and port. Throw to reject the host.
	 */
	assertHostAllowed?: ((hostname: string, url: URL) => void) | undefined;
	/**
	 * Optional shared resolved-address cache. Callers own its bounds/TTL; it
	 * keeps repeat fetches from re-resolving while staying short enough to
	 * defeat DNS rebinding.
	 */
	dnsCache?: MemoryCache<string[]> | undefined;
	/**
	 * Fetch session whose connection pool serves every hop. Callers that pass
	 * one keep its keep-alive bounds; the per-request `tls` pin below still
	 * replaces any session TLS as a whole. Omit for the default 300 s pool.
	 */
	session?: Bun.FetchSession | undefined;
	/** Runs after each redirect target is validated, before the next hop is fetched (e.g. to charge a quota per hop). */
	onRedirect?: ((url: URL) => void) | undefined;
}

const DEFAULT_ALLOWED_PROTOCOLS = ["https:"] as const;
const DEFAULT_MAX_REDIRECTS = 4;
const TRAILING_COLON = /:$/;
/** `lookup` takes no signal; a broken resolver must not hold the update/plugin path forever. */
const DNS_LOOKUP_TIMEOUT_MS = 10_000;

/** Fetch-spec redirect statuses — every hop is re-validated before it is followed. */
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

async function resolveHostAddresses(hostname: string, dnsCache: MemoryCache<string[]> | undefined): Promise<string[]> {
	const cached = dnsCache?.get(hostname);
	if (cached) return cached;

	const results = await withTimeout(lookup(hostname, { all: true, order: "ipv4first" }), DNS_LOOKUP_TIMEOUT_MS, `DNS lookup ${hostname}`);
	const addresses: string[] = results.map((entry: LookupAddress) => entry.address);
	dnsCache?.set(hostname, addresses);

	return addresses;
}

/**
 * Validates + resolves a URL to its public addresses. Returning them lets
 * callers PIN the connection to a vetted IP, closing the DNS-rebinding
 * TOCTOU window between validation and `fetch()`.
 */
async function resolvePublicTarget(rawUrl: string, options: GuardedFetchOptions): Promise<ResolvedTarget> {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch (error) {
		throw new DomainError("validation", "Download URL is not a valid URL", { cause: error, code: "download.invalid_url" });
	}

	const allowedProtocols = options.allowedProtocols ?? DEFAULT_ALLOWED_PROTOCOLS;
	if (!allowedProtocols.includes(parsed.protocol)) {
		const display = allowedProtocols.map((protocol) => protocol.replace(TRAILING_COLON, "")).join(", ");
		throw new DomainError("validation", `Only ${display} downloads are allowed, got: ${parsed.protocol}`, {
			code: "download.unsupported_protocol",
		});
	}

	if (parsed.username || parsed.password) {
		throw new DomainError("validation", "Download URL must not contain credentials", { code: "download.invalid_url" });
	}

	const host = normalizeHostname(parsed.hostname);
	options.assertHostAllowed?.(host, parsed);

	let addresses: string[];
	try {
		addresses = await resolveHostAddresses(host, options.dnsCache);
	} catch (error) {
		throw new DomainError("validation", `Download host does not resolve: ${parsed.hostname}`, {
			cause: error,
			code: "download.host_unresolved",
		});
	}

	if (addresses.length === 0 || addresses.some((address) => !isPublicIp(address))) {
		throw new DomainError("validation", "Download host resolves to a non-public address", { code: "download.host_blocked" });
	}

	const ordered = [...addresses.filter((address) => !address.includes(":")), ...addresses.filter((address) => address.includes(":"))];
	if (ordered.length === 0) {
		throw new DomainError("validation", "Download host resolves to a non-public address", { code: "download.host_blocked" });
	}

	return { url: parsed, addresses: ordered };
}

/** Rewrites a URL to connect to a specific (already-vetted) IP address. */
export function pinUrlToAddress(url: URL, address: string): string {
	const host = address.includes(":") ? `[${address}]` : address;
	const port = url.port ? `:${url.port}` : "";

	return `${url.protocol}//${host}${port}${url.pathname}${url.search}`;
}

/**
 * One hop against the vetted addresses in order. A rejected connection tries
 * the next address; any HTTP response — even an error status — is the answer
 * and comes back without retrying. The last connection error wins when every
 * address refuses.
 */
async function fetchAtVettedAddress(target: ResolvedTarget, init: RequestInit, headers: Headers): Promise<Response> {
	let lastError: unknown;
	for (const address of target.addresses) {
		try {
			return await fetch(pinUrlToAddress(target.url, address), {
				...init,
				headers,
				redirect: "manual",
				tls: { serverName: target.url.hostname },
			});
		} catch (error) {
			lastError = error;
		}
	}

	throw lastError;
}

/**
 * Fetch with the SSRF guard applied to every hop: manual redirect handling so
 * a public first hop cannot bounce fetch() into a private address. The
 * connection is pinned to the validated IP (no second DNS resolution), and
 * only an allowlist of headers is replayed on cross-origin hops, so a redirect
 * cannot exfiltrate a credential — including a custom auth header no denylist
 * would know about.
 */
export async function guardedFetch(url: string, options: GuardedFetchOptions = {}): Promise<Response> {
	const { allowedProtocols, maxRedirects, assertHostAllowed, dnsCache, crossOriginHeaders, onRedirect, ...init } = options;
	const guardOptions: GuardedFetchOptions = { allowedProtocols, maxRedirects, assertHostAllowed, dnsCache };
	const redirectLimit = maxRedirects ?? DEFAULT_MAX_REDIRECTS;

	const initial = await resolvePublicTarget(url, guardOptions);
	let current = initial;
	let currentInit = init;
	for (let hop = 0; ; hop++) {
		const sameOrigin = current.url.origin === initial.url.origin;
		const headers = headersForHop(currentInit.headers, sameOrigin, crossOriginHeaders);
		// `Host` must match the real hostname while we dial the vetted IP; TLS SNI
		// is set to the same name so certificate validation is unchanged.
		const pinnedHeaders = new Headers(headers ?? undefined);
		pinnedHeaders.set("Host", current.url.host);

		const response = await fetchAtVettedAddress(current, currentInit, pinnedHeaders);
		if (!REDIRECT_STATUS.has(response.status)) return response;

		const location = response.headers.get("location");
		if (!location) return response;

		// This hop's body is never read: cancel it so the socket returns to
		// the pool now instead of at GC. Covers the limit throw below and a
		// rejected next hop, which abandon the response the same way.
		await response.body?.cancel();

		if (hop >= redirectLimit) throw new DomainError("validation", "Too many download redirects", { code: "download.too_many_redirects" });

		// Match the fetch spec: 303 (and 301/302 for non-GET/HEAD) downgrade to GET.
		const method = (currentInit.method ?? "GET").toUpperCase();
		if (response.status === 303 || ((response.status === 301 || response.status === 302) && method !== "GET" && method !== "HEAD")) {
			currentInit = { ...currentInit, method: "GET", body: null };
		}

		current = await resolvePublicTarget(new URL(location, current.url).href, guardOptions);
		onRedirect?.(current.url);
	}
}

/**
 * Bounded pool for bulk downloads (artwork/provider images), which fan out to
 * many hosts in bursts. The default pool keeps idle sockets for 300 s; this
 * session drops them after 30 s and caps idle sockets per connection kind.
 * It carries no `tls` of its own: `guardedFetch`'s per-request
 * `tls: { serverName }` replaces session TLS wholesale, and pooling by that
 * per-request TLS configuration was measured intact (one connection reused
 * per host, idle sockets gone by 42 s, default pool still holding them at 65 s).
 */
const BULK_DOWNLOAD_IDLE_TIMEOUT_S = 30;
const BULK_DOWNLOAD_MAX_IDLE_SOCKETS = 8;

let bulkDownloadSession: Bun.FetchSession | undefined;

/** The shared bounded session for bulk downloads, created on first use. */
export function bulkDownloadFetchSession(): Bun.FetchSession {
	bulkDownloadSession ??= new Bun.FetchSession({
		keepAlive: { idleTimeout: BULK_DOWNLOAD_IDLE_TIMEOUT_S, maxIdleSockets: BULK_DOWNLOAD_MAX_IDLE_SOCKETS },
	});

	return bulkDownloadSession;
}

/** Drops the bulk session's idle connections; the next download recreates the session. */
export function closeBulkDownloadFetchSession(): void {
	bulkDownloadSession?.close();
	bulkDownloadSession = undefined;
}

/** Resolved-address cache bounds DNS lookups while still defeating rebinding within the TTL. */
const SHARED_DNS_CACHE_TTL_MS = 60_000;
const SHARED_DNS_CACHE_MAX_ENTRIES = 200;

let sharedDns: MemoryCache<string[]> | undefined;

/**
 * The one bounded DNS cache shared by plugin fetches and bulk image
 * downloads, created on first use. Entries hold raw resolved addresses;
 * `resolvePublicTarget` re-vets every address on each fetch, cached or
 * not, so a cached private address stays blocked. The 60 s TTL bounds
 * the rebinding window.
 */
export function sharedDnsCache(): MemoryCache<string[]> {
	sharedDns ??= new MemoryCache<string[]>({ ttlMs: SHARED_DNS_CACHE_TTL_MS, maxSize: SHARED_DNS_CACHE_MAX_ENTRIES, name: "shared-dns" });

	return sharedDns;
}

/**
 * The only headers replayed to a different origin on redirect, plus any names
 * the caller explicitly opted in via {@link GuardedFetchOptions.crossOriginHeaders}.
 * An allowlist, not a denylist: a custom credential header (a webhook
 * signature, a provider API key) is unknown to any fixed strip list and would
 * otherwise leak to whatever origin the first hop redirects to.
 */
const CROSS_ORIGIN_ALLOWED_HEADERS = ["accept", "accept-language", "content-type"] as const;

function headersForHop(
	headers: HeadersInit | undefined,
	sameOrigin: boolean,
	crossOriginHeaders: readonly string[] | undefined,
): Headers | undefined {
	if (!headers) return undefined;

	const merged = new Headers(headers);
	if (sameOrigin) return merged;

	const allowed = new Set<string>([...CROSS_ORIGIN_ALLOWED_HEADERS, ...(crossOriginHeaders ?? []).map((name) => name.toLowerCase())]);
	const filtered = new Headers();
	for (const [name, value] of merged) {
		if (allowed.has(name)) filtered.append(name, value);
	}

	return filtered;
}
