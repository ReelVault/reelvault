import { isIP } from "node:net";
import { Elysia } from "elysia";
import { applySecurityHeaders } from "@/api/middleware/security/security-headers.utils";
import { problemDetails } from "@/api/utils/problem-details.utils";
import { env } from "@/config/env.config";
import { redactCastLinkPath } from "@/modules/streaming/cast/cast-token.utils";
import { getNormalizedPathname, normalizeHttpUrl } from "@/utils/http/http.utils";
import { getNormalizedAllowedHosts, hasAllowedHosts } from "@/utils/http/origin-trust.utils";

const BRACKETS_PATTERN = /^\[|\]$/g;
const MISDIRECTED_STATUS = 421;
const HOST_NOT_ALLOWED_CODE = "network.host_not_allowed";

function isValidPort(value: string, start: number): boolean {
	let port = 0;
	for (let index = start; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code < 48 || code > 57) return false;

		port = port * 10 + (code - 48);
		if (port > 65535) return false;
	}

	return true;
}

function hasRefusedHostChar(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code <= 32 || code === 35 || code === 47 || code === 63 || code === 64 || code === 92) return true;
	}

	return false;
}

/** The `[start, end)` span of the host name inside a Host header: inside IPv6 brackets, else before the port colon. */
function hostBounds(value: string): { start: number; end: number } | undefined {
	if (value.charCodeAt(0) === 91) {
		const close = value.indexOf("]");
		if (close <= 1) return undefined;
		if (close + 1 < value.length && (value.charCodeAt(close + 1) !== 58 || !isValidPort(value, close + 2))) return undefined;

		return { start: 1, end: close };
	}

	const colon = value.indexOf(":");
	if (colon === -1) return { start: 0, end: value.length };
	if (!isValidPort(value, colon + 1)) return undefined;

	return colon === 0 ? undefined : { start: 0, end: colon };
}

/**
 * The host name a Host header names: no port, no IPv6 brackets, lower case.
 * Parsed by index scan instead of `new URL` per request. Space and the URL
 * delimiters `/ ? # \` and userinfo `@` are refused, as are a malformed
 * bracket pair and a non-numeric or out-of-range port — the cases `new URL`
 * threw on. A trailing dot is kept, like the URL hostname.
 */
function hostNameOfHeader(value: string): string | undefined {
	if (value.length === 0 || hasRefusedHostChar(value)) return undefined;

	const bounds = hostBounds(value);
	if (!bounds) return undefined;

	let hasUpperCase = false;
	for (let index = bounds.start; index < bounds.end; index++) {
		const code = value.charCodeAt(index);
		if (code === 91 || code === 93) return undefined;
		if (code >= 65 && code <= 90) hasUpperCase = true;
	}

	const hostName = value.slice(bounds.start, bounds.end);

	return hasUpperCase ? hostName.toLowerCase() : hostName;
}

// `APP_PUBLIC_URL` is boot-static, so its host name is parsed once; keyed by the
// value so a changed env value recomputes instead of serving the stale host.
let publicUrlHostCache: { url: string; hostName: string | undefined } | undefined;

function publicUrlHostName(): string | undefined {
	const url = env.APP_PUBLIC_URL;
	if (!url) return undefined;
	if (publicUrlHostCache?.url === url) return publicUrlHostCache.hostName;

	let hostName: string | undefined;
	try {
		hostName = normalizeHttpUrl(url).hostname.replaceAll(BRACKETS_PATTERN, "");
	} catch {
		hostName = undefined;
	}
	publicUrlHostCache = { url, hostName };

	return hostName;
}

function isHostListed(hostName: string): boolean {
	if (hostName === "localhost") return true;

	// An IP literal starts with a digit or `:` (IPv4/IPv6) or a hex letter (IPv6, which carries a
	// `:`); anything else is a DNS name `isIP` would only reject, so skip its ~70 ns scan.
	const first = hostName.charCodeAt(0);
	const couldBeIp =
		(first >= 48 && first <= 57) ||
		first === 58 ||
		(((first >= 97 && first <= 102) || (first >= 65 && first <= 70)) && hostName.includes(":"));
	if (couldBeIp && isIP(hostName) !== 0) return true;
	if (hostName === publicUrlHostName()) return true;

	return getNormalizedAllowedHosts().has(hostName);
}

/**
 * The refusal in the standard problem envelope. It is returned rather than
 * thrown: an error thrown from `onRequest` loses its body once the dedup
 * middleware's `mapResponse` hook runs.
 */
function misdirectedResponse(request: Request): Response {
	const headers: Record<string, unknown> = { "content-type": "application/problem+json" };
	applySecurityHeaders(request, { headers });

	const problem = problemDetails(MISDIRECTED_STATUS, HOST_NOT_ALLOWED_CODE, redactCastLinkPath(getNormalizedPathname(request)));

	return Response.json(
		{
			type: problem.type,
			title: problem.title,
			status: problem.status,
			detail: problem.detail,
			instance: problem.instance,
			statusCode: MISDIRECTED_STATUS,
			code: HOST_NOT_ALLOWED_CODE,
		},
		{ status: MISDIRECTED_STATUS, headers: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, String(value)])) },
	);
}

/**
 * DNS rebinding puts a page on an attacker's name in front of a LAN server, and
 * the browser then sends that name as the Host header. With `network.allowedHosts`
 * set, a request naming any other host is refused with 421 before routing. Off
 * (the default) when the list is empty.
 */
function isRequestHostAccepted(request: Request): boolean {
	if (!hasAllowedHosts()) return true;

	const hostHeader = request.headers.get("host");
	const hostName = hostHeader === null ? undefined : hostNameOfHeader(hostHeader);

	return hostName !== undefined && isHostListed(hostName);
}

export const hostAllowListMiddleware = new Elysia({ name: "HostAllowList" }).onRequest(({ request }) =>
	isRequestHostAccepted(request) ? undefined : misdirectedResponse(request),
);
