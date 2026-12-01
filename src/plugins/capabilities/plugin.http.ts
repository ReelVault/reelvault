import { isIP } from "node:net";
import { systemSettingsStore } from "@/config/system-settings.store";
import { timeoutSignal } from "@/utils/cancellation.utils";
import { DomainError } from "@/utils/domain.errors";
import { InMemoryRateLimiter } from "@/utils/in-memory.limiter";
import { MemoryCache } from "@/utils/memory.cache";
import { normalizeLower } from "@/utils/type.utils";
import { guardedFetch, isPublicAddress } from "@/utils/url-guard.utils";

const MAX_REDIRECTS = 5;
const PLUGIN_HTTP_PROTOCOLS = ["http:", "https:"] as const;
/** A plugin's own HTTP call must not outlive the request that triggered it. */
const PLUGIN_HTTP_TIMEOUT_MS = 30_000;
const SETTING_ALLOWED_DOMAINS = "plugins.http.allowedDomains";

const LOCAL_HOST_SUFFIXES = [".local", ".localhost", ".internal", ".home.arpa"];

/** Resolved-address cache bounds DNS lookups while still defeating rebinding within the TTL. */
const dnsCache = new MemoryCache<string[]>({ ttlMs: 60_000, maxSize: 200, name: "plugin-http-dns" });
/** The manifest's `httpRequestsPerMinute` is a fixed one-minute window per plugin. */
const PLUGIN_HTTP_QUOTA_WINDOW_MS = 60_000;
const pluginHttpLimiter = new InMemoryRateLimiter();

/** The limiter key of one plugin's request budget; the quota check and the usage read share it. */
function pluginHttpQuotaKey(pluginId: string): string {
	return `plugin:${pluginId}`;
}

/** Refuses a plugin that has spent its declared request budget for the current minute. */
export function assertPluginHttpQuota(pluginId: string, requestsPerMinute: number | undefined): void {
	if (requestsPerMinute === undefined) return;

	const quota = pluginHttpLimiter.consume(pluginHttpQuotaKey(pluginId), requestsPerMinute, PLUGIN_HTTP_QUOTA_WINDOW_MS);
	if (quota.allowed) return;

	throw new DomainError("too_many_requests", `Plugin ${pluginId} exceeded its HTTP request quota`, {
		code: "plugin.http.rate_limited",
		params: { plugin: pluginId, max: requestsPerMinute, retryAfterSeconds: Math.ceil(quota.resetMs / 1000) },
	});
}

/** Live use of one plugin's request budget. */
export interface PluginHttpQuotaUsage {
	/** Requests the plugin spent in the current one-minute window. */
	requests: number;
	/** Seconds until that window resets; absent until the first request starts a window, or when no quota is declared. */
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
	if (requestsPerMinute === undefined) return { requests: 0 };

	const usage = pluginHttpLimiter.peek(pluginHttpQuotaKey(pluginId), requestsPerMinute);
	if (usage === undefined) return { requests: 0 };

	return { requests: usage.count, resetSeconds: Math.ceil(usage.resetMs / 1000) };
}

/**
 * Pure domain check (unit-tested): `allowed` is a comma-separated list; empty
 * list = every public host allowed. A list entry also covers its subdomains.
 */
export function isHostAllowed(hostname: string, allowedList: string): boolean {
	const allowed = allowedList
		.split(",")
		.map((entry) => normalizeLower(entry))
		.filter(Boolean);
	if (allowed.length === 0) return true;

	const host = normalizeLower(hostname);

	return allowed.some((entry) => host === entry || host.endsWith(`.${entry}`));
}

/**
 * Plugin-specific destination policy layered on top of the shared SSRF guard:
 * the optional `plugins.http.allowedDomains` allowlist plus local-host and
 * IP-literal rejection. DNS-resolved private addresses are rejected by the
 * shared guard itself.
 */
function assertPluginHostAllowed(hostname: string, declaredHosts: readonly string[] | undefined): void {
	if (declaredHosts && declaredHosts.length > 0 && !isHostAllowed(hostname, declaredHosts.join(","))) {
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
export function guardedPluginFetch(input: RequestInfo | URL, init?: RequestInit, declaredHosts?: readonly string[]): Promise<Response> {
	const signal = timeoutSignal(PLUGIN_HTTP_TIMEOUT_MS, init?.signal ?? undefined);

	return guardedFetch(inputToUrl(input), {
		...init,
		signal,
		allowedProtocols: PLUGIN_HTTP_PROTOCOLS,
		maxRedirects: MAX_REDIRECTS,
		assertHostAllowed: (hostname) => assertPluginHostAllowed(hostname, declaredHosts),
		dnsCache,
	});
}
