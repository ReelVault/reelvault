import { env, parseAppPublicUrl } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { revisionMemo } from "@/config/settings-revision.cache";
import { systemSettingsStore } from "@/config/system-settings.store";
import { unique } from "@/utils/array/array.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { DomainError } from "@/utils/errors/domain.errors";

import { isLocalClientAddress, isLoopbackAddress, normalizeIp } from "./client-ip.utils";
import { isForwardedHttps } from "./cookie-scheme.utils";
import { escapeRegex, normalizeHttpUrl, parseOriginUrl } from "./http.utils";
import { isBareWildcardOrigin, isUsableOriginEntry } from "./origin-entry.utils";

/**
 * Which browser origins the server trusts: the local network, the configured public URL,
 * the admin-managed allowlist and the native client shells. Used by CORS, auth cookies and
 * the Better Auth trusted-origin list.
 */

const HTTP_URL_PATTERN = /^(https?:\/\/)([^/?]*)(.*)$/;
const HTTP_SCHEME_PREFIX = /^http:/;
const IP_SHAPED_HOST_PATTERN = /^[0-9.:*]+$/;
const HOST_BRACKETS_PATTERN = /^\[|\]$/g;
const NEVER_MATCH_REGEX = /(?!)/;
const LOCAL_DOMAIN_SUFFIXES = [".lan", ".local", ".home", ".home.arpa", ".internal"];
const FORWARDED_HOST_INVALID_PATTERN = /[/\\@\s]/;

/**
 * Whether a hostname is loopback: `localhost`, any `127/8` address or `::1`
 * (with or without brackets). The whole 127/8 range is loopback, so one rule
 * covers every spelling instead of only `127.0.0.1`.
 */
export function isLoopbackHost(hostname: string): boolean {
	const lower = hostname.toLowerCase();
	if (lower === "localhost") return true;

	const ip = normalizeIp(lower);

	return ip !== null && isLoopbackAddress(ip);
}

/**
 * Checks if a given hostname belongs to a local private network or loopback.
 * Results are memoized because hostnames repeat heavily on the request path.
 */
const localHostCache = new MemoryCache<boolean>({ ttlMs: -1, maxSize: 500, name: "local-host" });

export function isLocalNetworkHost(hostname: string): boolean {
	const cached = localHostCache.get(hostname);
	if (cached !== null) return cached;

	const result = computeLocalNetworkHost(hostname);
	localHostCache.set(hostname, result);

	return result;
}

function computeLocalNetworkHost(hostname: string): boolean {
	const lower = hostname.toLowerCase();
	if (isLoopbackHost(lower)) return true;

	// Every address on the local network, IPv6 included, by the one shared
	// definition (proxy trust, discovery and quality profiles use it too).
	if (isLocalClientAddress(lower)) return true;

	return LOCAL_DOMAIN_SUFFIXES.some((suffix) => lower.endsWith(suffix) || lower === suffix.slice(1));
}

const regexPatternCache = new MemoryCache<RegExp>({ ttlMs: -1, maxSize: 500, name: "regex-pattern" });
const patternOriginCache = new MemoryCache<string>({ ttlMs: -1, maxSize: 500, name: "pattern-origin" });

/**
 * Returns the cached `URL.origin` for a static pattern, avoiding a `new URL`
 * allocation per request for the same pattern.
 */
function getPatternOrigin(pattern: string): string | null {
	const cached = patternOriginCache.get(pattern);
	if (cached !== null) return cached || null;

	let origin = "";
	try {
		origin = normalizeHttpUrl(pattern).origin;
	} catch {
		// Invalid pattern yields no cached origin.
	}

	patternOriginCache.set(pattern, origin);

	return origin || null;
}

/**
 * Converts a wildcard string pattern (e.g. `http://*.ts:*` or `*.lan:3000`) into a RegExp.
 *
 * Semantics by position: in the HOST, `*` matches a single DNS label — except in
 * IP-shaped patterns (`192.168.*`), where it matches the rest of the numeric
 * host. This keeps `http://192.168.*:*` from also matching attacker-controlled
 * `http://192.168.evil.com`. In the PATH, `*` matches anything.
 */
export function wildcardPatternToRegex(pattern: string): RegExp {
	const trimmed = pattern.trim();
	const cached = regexPatternCache.get(trimmed);
	if (cached) return cached;

	if (isBareWildcardOrigin(trimmed)) {
		// A bare `*` host must never match anything: as an IP-shaped pattern it
		// previously matched every numeric literal origin.
		regexPatternCache.set(trimmed, NEVER_MATCH_REGEX);

		return NEVER_MATCH_REGEX;
	}

	const hasScheme = trimmed.includes("://");
	const withScheme = hasScheme ? trimmed : `http://${trimmed}`;

	const match = HTTP_URL_PATTERN.exec(withScheme);
	let regexString: string;
	if (match) {
		const scheme = match[1] ?? "";
		const host = match[2] ?? "";
		const rest = match[3] ?? "";
		const ipShaped = IP_SHAPED_HOST_PATTERN.test(host);
		const wildcard = ipShaped ? "[0-9.]*" : "[^.]*";
		const schemePattern = hasScheme ? escapeRegex(scheme) : "https?://";
		regexString = `^${schemePattern}${escapeRegex(host).replaceAll(String.raw`\*`, wildcard)}${escapeRegex(rest).replaceAll(String.raw`\*`, ".*")}$`;
	} else {
		regexString = `^${escapeRegex(withScheme).replaceAll(String.raw`\*`, ".*")}$`;
	}

	const compiled = new RegExp(regexString, "i");
	regexPatternCache.set(trimmed, compiled);

	return compiled;
}

function matchOriginRule(origin: string, rule: string | RegExp): boolean {
	if (rule instanceof RegExp) return rule.test(origin);

	if (rule === origin) return true;

	if (rule.includes("*")) return wildcardPatternToRegex(rule).test(origin);

	const patternOrigin = getPatternOrigin(rule);
	if (patternOrigin === origin) return true;

	// A bare host is scheme-agnostic; normalizeHttpUrl stores its http:// form.
	return patternOrigin !== null && !rule.includes("://") && origin === patternOrigin.replace(HTTP_SCHEME_PREFIX, "https:");
}

function matchesOriginRules(origin: string, rules: ReadonlyArray<string | RegExp>): boolean {
	for (const rule of rules) {
		if (matchOriginRule(origin, rule)) return true;
	}

	return false;
}

let publicUrlOriginCache: string | null | undefined;

function getPublicUrlOrigin(): string | null {
	if (publicUrlOriginCache === undefined) {
		try {
			publicUrlOriginCache = parseAppPublicUrl(env.APP_PUBLIC_URL)?.origin ?? null;
		} catch {
			publicUrlOriginCache = null;
		}
	}

	return publicUrlOriginCache;
}

/**
 * The origin a link handed to a client is built on: the configured public URL when the server has one, otherwise the
 * origin the request arrived on. A configured URL is used as given, so the Host header of a request cannot pick it.
 * With neither — a host-less request and no configured public URL — there is no origin to hand out, so the caller
 * is refused with `network.host_required` instead of an invented one.
 */
export function resolvePublicOrigin(
	request: Request,
	configuredOrigin: string | null = getPublicUrlOrigin(),
	trustedProxyCount: number = serverConfig.network.trustedProxyCount,
): string {
	if (configuredOrigin !== null) return configuredOrigin;

	const forwardedHost = trustedProxyCount > 0 ? request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() : undefined;
	const requestUrl = browserRequestUrl(request, trustedProxyCount);
	const parsed = parseOriginUrl(requestUrl);
	let origin =
		forwardedHost && forwardedHost.length > 0 && !FORWARDED_HOST_INVALID_PATTERN.test(forwardedHost) && parsed
			? parseOriginUrl(`${parsed.protocol}//${forwardedHost}`)?.origin
			: undefined;
	origin ??= parsed?.origin;
	if (!origin) {
		throw new DomainError("validation", "Request has no Host header to build an absolute URL from", { code: "network.host_required" });
	}

	return origin;
}

/**
 * Origins of the native client shells, allowed before the general protocol
 * allowlist (they never share the server's scheme/host):
 * - Tauri desktop: `tauri://localhost` (macOS/Linux) or `http://tauri.localhost` (Windows).
 * - Capacitor mobile: Android WebView serves over https with the appId as
 *   hostname (`https://pl.reelvault.mobile`), iOS over `capacitor://localhost`.
 * Only those exact origins are trusted (no suffix wildcard, no arbitrary
 * `https://localhost:<port>`); loopback origins are handled by their own rule.
 * All of them must pass CORS **with credentials**, so they need to be explicit.
 */
function isNativeShellOrigin(parsed: URL): boolean {
	if (parsed.port !== "") return false;

	if (parsed.protocol === "tauri:" && parsed.hostname === "localhost") return true;

	if (parsed.protocol === "http:" && parsed.hostname === "tauri.localhost") return true;

	if (parsed.protocol === "capacitor:" && parsed.hostname === "localhost") return true;

	return parsed.protocol === "https:" && parsed.hostname === "pl.reelvault.mobile";
}

/**
 * Dynamic allowed origins for the current settings revision. The store clones
 * the array on every read, so cache the clone until the revision moves —
 * this runs on every request carrying an `Origin` header. `APP_ALLOWED_ORIGINS`
 * seeds the setting default, so the stored value is the single source of truth
 * once an administrator changes it.
 */
const dynamicOrigins = revisionMemo((): readonly string[] => serverConfig.network.allowedOrigins);

/** Host names the operator listed for this server (`network.allowedHosts`), memoized per settings revision like allowed origins. */
const dynamicAllowedHosts = revisionMemo((): readonly string[] => serverConfig.network.allowedHosts);

function normalizedHostName(hostname: string): string {
	return hostname.toLowerCase().replaceAll(HOST_BRACKETS_PATTERN, "");
}

function allowedHostName(entry: string): string | null {
	try {
		return normalizedHostName(normalizeHttpUrl(entry.trim()).hostname);
	} catch {
		return null;
	}
}

/** Normalized hostnames of `network.allowedHosts`, memoized per settings revision like the allowed origins — the
 * entries are static between writes, so `new URL` normalization runs once per revision instead of per request. */
const normalizedAllowedHosts = revisionMemo((): ReadonlySet<string> => {
	const hosts = new Set<string>();
	for (const entry of dynamicAllowedHosts()) {
		const hostname = allowedHostName(entry);
		if (hostname !== null) hosts.add(hostname);
	}

	return hosts;
});

/** Whether `network.allowedHosts` names any host, from the revision-memoized clone — no per-request array copy.
 * Entries that normalize to nothing still count: a list of only invalid entries keeps the host check on. */
export function hasAllowedHosts(): boolean {
	return dynamicAllowedHosts().length > 0;
}

/** Normalized host names of `network.allowedHosts` for the current settings revision (see above). */
export function getNormalizedAllowedHosts(): ReadonlySet<string> {
	return normalizedAllowedHosts();
}

/**
 * Whether the host a request arrived on may be trusted as the server's own host: loopback, a private or
 * local-network host (the shared LAN definition, IPv6 included), the configured public URL's host, or a
 * name in `network.allowedHosts`. A Host header alone proves none of these, so an unconfigured public
 * name that merely matches the Origin is not trusted this way; explicit allowlist entries still decide
 * through the rules in {@link isOriginAllowed}.
 */
function isTrustedSelfHost(hostname: string): boolean {
	const normalized = normalizedHostName(hostname);
	if (normalized.length === 0) return false;

	if (isLocalNetworkHost(normalized)) return true;

	const publicOrigin = getPublicUrlOrigin();
	if (publicOrigin !== null && normalizedHostName(parseOriginUrl(publicOrigin)?.hostname ?? "") === normalized) return true;

	return normalizedAllowedHosts().has(normalized);
}

/**
 * Checks if the requested origin is allowed based on dynamic settings, LAN trust, and env config.
 * `requestUrl` is the URL the request was sent to: an origin equal to it is the page's own origin, but it is
 * only accepted when the request host is trusted in its own right ({@link isTrustedSelfHost}) — the request URL
 * is built from the Host header, so equality alone would trust any name put in both headers.
 */
export function isOriginAllowed(
	reqOrigin: string | null | undefined,
	explicitAllowedOrigins?: ReadonlyArray<string | RegExp>,
	requestUrl?: string,
): boolean {
	if (!reqOrigin) return false;

	const parsed = parseOriginUrl(reqOrigin);
	if (!parsed) return false;

	// URL.origin is "null" for non-special schemes, so compare protocol + host.
	if (isNativeShellOrigin(parsed)) {
		return true;
	}

	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return false;
	}

	const requestParsed = requestUrl === undefined ? undefined : parseOriginUrl(requestUrl);
	if (requestParsed && requestParsed.origin === parsed.origin && isTrustedSelfHost(requestParsed.hostname)) {
		return true;
	}

	// 1. Loopback is this machine, always trusted. Private and local-domain hosts (192.168.x.x, *.lan, *.local, etc.) need the setting.
	if (isLoopbackHost(parsed.hostname)) {
		return true;
	}

	if (serverConfig.network.trustLocalNetworks && isLocalNetworkHost(parsed.hostname)) {
		return true;
	}

	// 2. Check APP_PUBLIC_URL
	const publicOrigin = getPublicUrlOrigin();
	if (publicOrigin && publicOrigin === parsed.origin) {
		return true;
	}

	// 3. Allowed origins from the database / system settings store (env seeds the default)
	const allowedOrigins = dynamicOrigins();
	if (allowedOrigins.length > 0 && matchesOriginRules(reqOrigin, allowedOrigins)) {
		return true;
	}

	// 4. Explicitly passed origins/regexes (if provided)
	if (explicitAllowedOrigins && explicitAllowedOrigins.length > 0 && matchesOriginRules(reqOrigin, explicitAllowedOrigins)) {
		return true;
	}

	return false;
}

/**
 * Per-request memo for {@link isOriginAllowed}: CORS credentials, the CORS origin callback and
 * the auth origin guard all ask about the same request with no explicit allowlist, so one
 * evaluation serves every site. A changed `Origin` header string recomputes.
 */
const requestOriginCache = new WeakMap<Request, { origin: string | null; allowed: boolean }>();

/**
 * Bounded cross-request memo for {@link isOriginAllowed} with no explicit allowlist. The first
 * evaluator on each new request otherwise pays a full evaluation; repeat requests for the same
 * origin and request authority (pagination/cursor query strings differ) reuse the verdict. The
 * settings revision is part of the key: every verdict input is pure, boot-static (env) or read
 * through the system-settings store, whose revision moves on every write, so a flipped setting
 * can never serve a stale verdict. Test/reset hook: {@link clearRequestOriginMemo}.
 */
const REQUEST_ORIGIN_MEMO_MAX_ENTRIES = 512;
const requestOriginMemo = new MemoryCache<boolean>({
	ttlMs: -1,
	maxSize: REQUEST_ORIGIN_MEMO_MAX_ENTRIES,
	name: "origin-request-decision",
});

/** Drops every memoized cross-request origin decision. */
export function clearRequestOriginMemo(): void {
	requestOriginMemo.clear();
}

/**
 * The textual scheme://authority slice of a request URL: everything the origin decision can
 * read from the request URL (parsed origin and hostname) is determined by it, while path and
 * query are not — so cursor URLs share one memo entry instead of missing the parse cache by
 * their distinct query strings. A URL without `://` keeps its full text as the key: the parsed
 * form is then not a scheme/authority slice, and distinct texts stay distinct entries.
 */
function requestAuthorityText(url: string): string {
	const authorityStart = url.indexOf("://");
	if (authorityStart === -1) return url;

	const start = authorityStart + 3;
	let end = url.indexOf("/", start);
	const queryStart = url.indexOf("?", start);
	if (queryStart !== -1 && (end === -1 || queryStart < end)) end = queryStart;
	const fragmentStart = url.indexOf("#", start);
	if (fragmentStart !== -1 && (end === -1 || fragmentStart < end)) end = fragmentStart;

	return end === -1 ? url : url.slice(0, end);
}

const PLAIN_HTTP_PREFIX = "http:";

/**
 * The request URL as the browser sees it. When a trusted proxy terminates TLS the
 * server receives plain HTTP while the browser's Origin carries `https:`; the
 * proxy's `X-Forwarded-Proto` restores the scheme, so the same-origin comparison
 * is not decided by the inner hop's transport. Without a trusted proxy, or when
 * the attested hop is not HTTPS, the URL is returned unchanged.
 */
export function browserRequestUrl(request: Request, trustedProxyCount: number = serverConfig.network.trustedProxyCount): string {
	if (trustedProxyCount <= 0) return request.url;
	if (!request.url.startsWith(PLAIN_HTTP_PREFIX)) return request.url;
	if (!isForwardedHttps(request.headers.get("x-forwarded-proto"))) return request.url;

	return `https:${request.url.slice(PLAIN_HTTP_PREFIX.length)}`;
}

export function isRequestOriginAllowed(request: Request): boolean {
	const origin = request.headers.get("origin");
	// Constant false: no memo entry is worth allocating for a header that cannot change the verdict.
	if (origin === null) return false;

	const cached = requestOriginCache.get(request);
	if (cached?.origin === origin) return cached.allowed;

	const requestUrl = browserRequestUrl(request);
	const memoKey = `${systemSettingsStore.revision}\0${origin}\0${requestAuthorityText(requestUrl)}`;
	const memoized = requestOriginMemo.get(memoKey);
	if (memoized !== null) {
		requestOriginCache.set(request, { origin, allowed: memoized });

		return memoized;
	}

	const allowed = isOriginAllowed(origin, undefined, requestUrl);
	requestOriginMemo.set(memoKey, allowed);
	requestOriginCache.set(request, { origin, allowed });

	return allowed;
}

/** Origins named in settings, env or the public URL — no LAN-suffix or native-shell wildcard trust. */
export function isExplicitlyAllowedOrigin(origin: string): boolean {
	const parsed = parseOriginUrl(origin);
	if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return false;

	const publicOrigin = getPublicUrlOrigin();
	if (publicOrigin !== null && publicOrigin === parsed.origin) return true;

	const configured = dynamicOrigins();

	return configured.length > 0 && matchesOriginRules(origin, configured);
}

/**
 * A WebSocket upgrade carries ambient cookies, so it only trusts origins that
 * name this host exactly (or the website/API sibling: `api.reelvault.lan` also
 * accepts `reelvault.lan`), native shells, and explicitly configured origins.
 * The broad `*.lan`/`*.local` CORS trust would let any local site open a socket,
 * and naming the request host is not enough on its own: the host must be trusted
 * in its own right ({@link isTrustedSelfHost}), because the request URL is built
 * from the Host header.
 */
export function isWebSocketOriginAllowed(requestUrl: string, origin: string | null | undefined): boolean {
	if (!origin) return false;

	const parsedOrigin = parseOriginUrl(origin);
	const parsedRequest = parseOriginUrl(requestUrl);
	if (!(parsedOrigin && parsedRequest)) return false;

	if (isNativeShellOrigin(parsedOrigin)) return true;
	if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") return false;

	const requestHost = parsedRequest.hostname.toLowerCase();
	const originHost = parsedOrigin.hostname.toLowerCase();
	if (parsedOrigin.origin === parsedRequest.origin && isTrustedSelfHost(requestHost)) return true;

	const apiSibling = requestHost.startsWith("api.") ? requestHost.slice(4) : null;
	const sameSchemeAndPort = parsedOrigin.protocol === parsedRequest.protocol && parsedOrigin.port === parsedRequest.port;
	if (
		apiSibling !== null &&
		originHost === apiSibling &&
		sameSchemeAndPort &&
		(isTrustedSelfHost(requestHost) || isTrustedSelfHost(originHost))
	) {
		return true;
	}

	return isExplicitlyAllowedOrigin(origin);
}

const BOTH_SCHEMES = ["http", "https"] as const;

/** Native shells trusted by {@link isNativeShellOrigin} — they never share the
 * server's scheme/host, so they need explicit patterns in the auth origin list. */
const NATIVE_SHELL_ORIGIN_PATTERNS = [
	"tauri://localhost",
	"http://tauri.localhost",
	"capacitor://localhost",
	"https://pl.reelvault.mobile",
] as const;

/**
 * Loopback hosts as Better Auth wildcard patterns. `127.*` covers the whole of
 * 127/8: Better Auth's matcher lets `*` cross dots and then requires an
 * IP-shaped pattern's host to be a valid IPv4 literal, so `127.example.com`
 * cannot match. `[::1]` is the IPv6 loopback spelling a browser sends.
 */
const LOOPBACK_ORIGIN_HOSTS = ["localhost", "127.*", "[::1]"] as const;

/** RFC1918 ranges trusted by {@link isPrivateIpv4}. 172.16/12 is expanded into
 * its 16 /16 blocks because Better Auth's wildcard matcher accepts only one
 * `*` per host label. */
const PRIVATE_IPV4_172_HOSTS = Array.from({ length: 16 }, (_, index) => `172.${index + 16}.*`);
const LOCAL_DOMAIN_ORIGIN_HOSTS = LOCAL_DOMAIN_SUFFIXES.map((suffix) => `*.${suffix.slice(1)}`);

function originPatterns(hosts: readonly string[], schemes: readonly string[]): string[] {
	return schemes.flatMap((scheme) => hosts.map((host) => `${scheme}://${host}:*`));
}

/** Origins Better Auth's wildcard matcher accepts statically. Derived from the
 * same definitions the runtime trust checks use, so adding a local suffix or a
 * native shell does not require editing a second list. */
const STATIC_TRUSTED_ORIGIN_PATTERNS: readonly string[] = [
	...NATIVE_SHELL_ORIGIN_PATTERNS,
	...originPatterns(LOOPBACK_ORIGIN_HOSTS, BOTH_SCHEMES),
	...originPatterns(["10.*"], BOTH_SCHEMES),
	...originPatterns(PRIVATE_IPV4_172_HOSTS, BOTH_SCHEMES),
	...originPatterns(["192.168.*"], BOTH_SCHEMES),
	...originPatterns(LOCAL_DOMAIN_ORIGIN_HOSTS, BOTH_SCHEMES),
];

let staticTrustedOriginPatterns: string[] | undefined;
const dynamicPatterns = revisionMemo((): string[] => {
	const origins = dynamicOrigins().filter((origin) => isUsableOriginEntry(origin));
	const base = staticTrustedOriginPatterns ? [...staticTrustedOriginPatterns] : [];

	return origins.length === 0 ? base : unique([...base, ...origins]);
});

/**
 * Builds standard wildcard patterns and configured origins for Better Auth and CORS fallback.
 * Static patterns are computed once; the merged dynamic list (seeded from env through the
 * settings default) is cached per settings revision.
 */
export function getTrustedOriginPatterns(): string[] {
	if (!staticTrustedOriginPatterns) {
		const base = [...STATIC_TRUSTED_ORIGIN_PATTERNS];
		const publicOrigin = getPublicUrlOrigin();
		if (publicOrigin) base.push(publicOrigin);

		staticTrustedOriginPatterns = unique(base);
	}

	return dynamicPatterns();
}
