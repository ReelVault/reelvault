import { isIP } from "node:net";

import type { PluginCapabilityName, PluginManifest } from "@reelvault/sdk/plugin";

import { systemSettingsStore } from "@/config/system-settings.store";
import { timeoutSignal } from "@/utils/async/cancellation.utils";
import { InMemoryRateLimiter } from "@/utils/cache/in-memory.limiter";
import { DomainError } from "@/utils/errors/domain.errors";
import { guardedFetch, isPublicAddress, sharedDnsCache } from "@/utils/http/url-guard.utils";
import { normalizeLower } from "@/utils/types/type.utils";

const MAX_REDIRECTS = 5;
const PLUGIN_HTTP_PROTOCOLS = ["http:", "https:"] as const;
/** A plugin's own HTTP call must not outlive the request that triggered it. */
const PLUGIN_HTTP_TIMEOUT_MS = 30_000;
const SETTING_ALLOWED_DOMAINS = "plugins.http.allowedDomains";

const LOCAL_HOST_SUFFIXES = [".local", ".localhost", ".internal", ".home.arpa"];
/** The port a scheme uses when the URL names none, so an explicit `:443` and an omitted port compare equal. */
const DEFAULT_PROTOCOL_PORTS: Readonly<Record<string, string>> = { "http:": "80", "https:": "443" };
const EXPLICIT_PORT = /:\d+$/;
/** The manifest's `httpRequestsPerMinute` is a fixed one-minute window per plugin. */
const PLUGIN_HTTP_QUOTA_WINDOW_MS = 60_000;
/** Conservative default when a manifest omits `httpRequestsPerMinute`. */
const DEFAULT_PLUGIN_HTTP_REQUESTS_PER_MINUTE = 60;
const PLUGIN_HTTP_OVERFLOW_SCOPE = "plugin-http";
const pluginHttpLimiter = new InMemoryRateLimiter();

/** The limiter key of one plugin's request budget; the quota check and the usage read share it. */
function pluginHttpQuotaKey(pluginId: string): string {
	return `plugin:${pluginId}`;
}

/** Refuses a plugin that has spent its declared request budget for the current minute. */
export function assertPluginHttpQuota(pluginId: string, requestsPerMinute: number | undefined): void {
	const limit = requestsPerMinute ?? DEFAULT_PLUGIN_HTTP_REQUESTS_PER_MINUTE;
	const quota = pluginHttpLimiter.consume(
		pluginHttpQuotaKey(pluginId),
		limit,
		PLUGIN_HTTP_QUOTA_WINDOW_MS,
		Date.now(),
		PLUGIN_HTTP_OVERFLOW_SCOPE,
	);
	if (quota.allowed) return;

	throw new DomainError("too_many_requests", `Plugin ${pluginId} exceeded its HTTP request quota`, {
		code: "plugin.http.rate_limited",
		params: { plugin: pluginId, max: limit, retryAfterSeconds: Math.ceil(quota.resetMs / 1000) },
	});
}

/** Live use of one plugin's request budget. */
export interface PluginHttpQuotaUsage {
	/** Requests the plugin spent in the current one-minute window. */
	requests: number;
	/** Seconds until that window resets; absent until the first request starts a window. */
	resetSeconds?: number;
}

/**
 * Reads how much of the plugin's request budget the current minute already
 * spent. Reading never consumes a request, so an admin view cannot push a
 * plugin over its limit. A plugin that has not made a request yet has no
 * window to count down, so the reset time is omitted rather than reporting a
 * full window that is not running.
 */
export function getPluginHttpQuotaUsage(pluginId: string, requestsPerMinute: number | undefined): PluginHttpQuotaUsage {
	const limit = requestsPerMinute ?? DEFAULT_PLUGIN_HTTP_REQUESTS_PER_MINUTE;
	const usage = pluginHttpLimiter.peek(
		pluginHttpQuotaKey(pluginId),
		limit,
		Date.now(),
		PLUGIN_HTTP_QUOTA_WINDOW_MS,
		PLUGIN_HTTP_OVERFLOW_SCOPE,
	);
	if (usage === undefined) return { requests: 0 };

	return { requests: usage.count, resetSeconds: Math.ceil(usage.resetMs / 1000) };
}

/** Hostname matching shared by the admin allowlist and the manifest's declared hosts: a grant covers its subdomains. */
function matchesHostOrSubdomain(host: string, entry: string): boolean {
	return host === entry || host.endsWith(`.${entry}`);
}

/**
 * The last split allowlist, reused while the list string is unchanged. The
 * parse is a pure function of the string, so the string itself is the key and
 * no revision window can go stale; production passes the one settings string
 * on every hop, and alternating strings simply re-parse. The cached array is
 * internal and read-only.
 */
let cachedAllowedList: string | undefined;
let cachedAllowedEntries: string[] = [];

function parseAllowedList(allowedList: string): string[] {
	if (allowedList === cachedAllowedList) return cachedAllowedEntries;

	cachedAllowedList = allowedList;
	cachedAllowedEntries = allowedList
		.split(",")
		.map((entry) => normalizeLower(entry))
		.filter(Boolean);

	return cachedAllowedEntries;
}

/**
 * Pure domain check (unit-tested): `allowed` is a comma-separated list; empty
 * list = every public host allowed. A list entry also covers its subdomains.
 */
export function isHostAllowed(hostname: string, allowedList: string): boolean {
	const allowed = parseAllowedList(allowedList);
	if (allowed.length === 0) return true;

	const host = normalizeLower(hostname);

	return allowed.some((entry) => matchesHostOrSubdomain(host, entry));
}

/** One manifest host grant: a hostname, plus a scheme and/or port when the entry names them. */
interface DeclaredHost {
	hostname: string;
	/** Only set when the entry writes a scheme; absent means any http(s) scheme. */
	protocol?: string | undefined;
	/** Only set when the entry writes a port; absent means any port. */
	port?: string | undefined;
}

/** The URL's port, including the scheme default — so `https://host:443` and `https://host` compare equal. */
function effectivePort(url: URL): string {
	if (url.port !== "") return url.port;

	return DEFAULT_PROTOCOL_PORTS[url.protocol] ?? "";
}

/**
 * Reads one manifest `hosts` entry as a grant. A bare entry is parsed as
 * `https://` only to obtain its hostname; whether the scheme and port were
 * actually written decides whether they constrain the request.
 */
function parseDeclaredHost(entry: string): DeclaredHost | undefined {
	const trimmed = entry.trim();
	if (trimmed === "") return undefined;

	const schemeEnd = trimmed.indexOf("://");
	const authority = schemeEnd === -1 ? trimmed : trimmed.slice(schemeEnd + 3);
	const hostPort = authority.split("/")[0] ?? "";

	let url: URL;
	try {
		url = new URL(schemeEnd === -1 ? `https://${trimmed}` : trimmed);
	} catch {
		return undefined;
	}

	const hostname = normalizeLower(url.hostname);
	if (hostname === "") return undefined;

	return {
		hostname,
		protocol: schemeEnd === -1 ? undefined : url.protocol,
		port: EXPLICIT_PORT.test(hostPort) ? effectivePort(url) : undefined,
	};
}

/**
 * Parsed declared hosts keyed by the strings array's identity. A scope sets
 * its hosts once from the manifest and replaces them wholesale on reload, so
 * the array reference is a reliable key; the WeakMap drops the parse with the
 * array, and the count check catches an in-place push/pop. No other caller
 * mutates a declared list in place.
 */
const parsedDeclaredHostsCache = new WeakMap<readonly string[], { count: number; hosts: Array<DeclaredHost | undefined> }>();

function parsedDeclaredHosts(declaredHosts: readonly string[]): Array<DeclaredHost | undefined> {
	const cached = parsedDeclaredHostsCache.get(declaredHosts);
	if (cached !== undefined && cached.count === declaredHosts.length) return cached.hosts;

	const hosts = declaredHosts.map((entry) => parseDeclaredHost(entry));
	parsedDeclaredHostsCache.set(declaredHosts, { count: declaredHosts.length, hosts });

	return hosts;
}

/**
 * Whether a request URL is covered by the manifest's declared hosts. A grant
 * matches its hostname and subdomains; a written scheme or port must match the
 * request's, while an omitted one keeps the documented any-scheme/any-port
 * meaning. The manifest validator guarantees the entry syntax; a malformed
 * entry that slips through simply grants nothing.
 *
 * Absent declarations (`undefined`, a legacy v1 manifest) keep the historical
 * unrestricted read; an explicitly empty list — a v2 manifest that declared no
 * hosts — grants nothing.
 */
export function isDeclaredHostAllowed(url: URL, declaredHosts: readonly string[] | undefined): boolean {
	if (declaredHosts === undefined) return true;
	if (declaredHosts.length === 0) return false;

	const hostname = normalizeLower(url.hostname);
	const protocol = url.protocol;
	const port = effectivePort(url);

	return parsedDeclaredHosts(declaredHosts).some((declared) => {
		if (!declared) return false;
		if (!matchesHostOrSubdomain(hostname, declared.hostname)) return false;
		if (declared.protocol !== undefined && declared.protocol !== protocol) return false;

		return declared.port === undefined || declared.port === port;
	});
}

/**
 * Plugin-specific destination policy layered on top of the shared SSRF guard:
 * the optional `plugins.http.allowedDomains` allowlist plus local-host and
 * IP-literal rejection. DNS-resolved private addresses are rejected by the
 * shared guard itself.
 */
function assertPluginHostAllowed(hostname: string, url: URL, declaredHosts: readonly string[] | undefined): void {
	if (!isDeclaredHostAllowed(url, declaredHosts)) {
		throw new DomainError("forbidden", `Plugin fetch to '${hostname}' is outside the hosts declared in its manifest`, {
			code: "plugin.http.host_not_declared",
			params: { host: hostname },
		});
	}

	const allowedList = systemSettingsStore.get(SETTING_ALLOWED_DOMAINS);
	if (!isHostAllowed(hostname, allowedList)) {
		throw new DomainError("forbidden", `Destination host '${hostname}' is not on the plugins.http.allowedDomains allowlist`, {
			code: "plugin.http.host_not_allowed",
		});
	}

	if (hostname === "localhost" || LOCAL_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
		throw new DomainError("forbidden", `Plugin HTTP fetch to a local host is not allowed: ${hostname}`, {
			code: "plugin.http.private_address",
		});
	}

	if (isIP(hostname) !== 0 && !isPublicAddress(hostname)) {
		throw new DomainError("forbidden", `Plugin HTTP fetch to a private address is not allowed: ${hostname}`, {
			code: "plugin.http.private_address",
		});
	}
}

function inputToUrl(input: RequestInfo | URL): string {
	if (typeof input === "string") return input;

	if (input instanceof URL) return input.href;

	return input.url;
}

/**
 * Drop-in `fetch` replacement handed to providers and the `httpFetch` plugin
 * capability. Same signature as `fetch`, but every hop is SSRF-guarded:
 * http(s)-only, allowlist/local-host policy, and pinned to a vetted public IP.
 */
export function guardedPluginFetch(
	input: RequestInfo | URL,
	init?: RequestInit,
	declaredHosts?: readonly string[],
	onRedirect?: (url: URL) => void,
): Promise<Response> {
	const signal = timeoutSignal(PLUGIN_HTTP_TIMEOUT_MS, init?.signal ?? undefined);

	return guardedFetch(inputToUrl(input), {
		...init,
		signal,
		allowedProtocols: PLUGIN_HTTP_PROTOCOLS,
		maxRedirects: MAX_REDIRECTS,
		assertHostAllowed: (hostname, url) => assertPluginHostAllowed(hostname, url, declaredHosts),
		dnsCache: sharedDnsCache(),
		onRedirect,
	});
}

/** What the outbound gate reads from a plugin scope: the capability declaration, the request quota and the declared hosts. */
export interface PluginHttpGate {
	useCapability(capability: PluginCapabilityName): void;
	getQuotas(): PluginManifest["quotas"];
	getHttpHosts(): readonly string[] | undefined;
}

/**
 * The one outbound fetch a plugin makes. The `httpFetch` capability, the manifest's request quota and its declared hosts apply
 * to `host.http` and to a provider's `http` alike. Throws synchronously; callers wrap it in an async function.
 */
export function fetchForPlugin(pluginId: string, gate: PluginHttpGate, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	gate.useCapability("httpFetch");
	const requestsPerMinute = gate.getQuotas()?.httpRequestsPerMinute;
	assertPluginHttpQuota(pluginId, requestsPerMinute);

	// Every followed redirect is a plugin HTTP request too, so the declared budget covers each hop.
	return guardedPluginFetch(input, init, gate.getHttpHosts(), () => assertPluginHttpQuota(pluginId, requestsPerMinute));
}
