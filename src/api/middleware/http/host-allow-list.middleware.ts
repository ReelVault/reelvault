import { isIP } from "node:net";

import { Elysia } from "elysia";

import { applySecurityHeaders } from "@/api/middleware/security/security-headers.utils";
import { problemDetails } from "@/api/utils/problem-details.utils";
import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { redactCastLinkPath } from "@/modules/streaming/cast/cast-token.utils";
import { getNormalizedPathname, normalizeHttpUrl } from "@/utils/http/http.utils";
import { getNormalizedAllowedHosts, hasAllowedHosts, isRequestOriginAllowed } from "@/utils/http/origin-trust.utils";
import { createLogger } from "@/utils/logging/logger.utils";

const logger = createLogger("HostAllowList");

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

/** Whether the tail after the host span is empty, or `:` plus a valid port (bracketed form also needs a non-empty host span). */
function hasValidHostTail(value: string, bracketed: boolean, end: number): boolean {
	const length = value.length;
	if (bracketed) {
		if (end === length || end <= 1) return false;

		return end + 1 === length || (value.charCodeAt(end + 1) === 58 && isValidPort(value, end + 2));
	}

	return end !== 0 && (end === length || isValidPort(value, end + 1));
}

/**
 * The host name a Host header names: no port, no IPv6 brackets, lower case.
 * One scan over the host span — to the closing bracket in bracketed form,
 * else to the port colon — checks refused chars, stray brackets and upper
 * case together. Refused chars in the tail need no separate check: the
 * bracket suffix must be `:` plus a valid port and the plain tail must be a
 * valid port, and every refused char is a non-digit there. Parsed by index
 * scan instead of `new URL` per request. Space and the URL delimiters
 * `/ ? # \` and userinfo `@` are refused, as are a malformed bracket pair
 * and a non-numeric or out-of-range port — the cases `new URL` threw on.
 * A trailing dot is kept, like the URL hostname.
 */
function hostNameOfHeader(value: string): string | undefined {
	const length = value.length;
	if (length === 0) return undefined;

	const bracketed = value.charCodeAt(0) === 91;
	const start = bracketed ? 1 : 0;
	const terminator = bracketed ? 93 : 58;

	let end = length;
	let hasUpperCase = false;
	for (let index = start; index < length; index++) {
		const code = value.charCodeAt(index);
		if (code === terminator) {
			end = index;
			break;
		}
		if (code <= 32 || code === 35 || code === 47 || code === 63 || code === 64 || code === 92 || code === 91 || code === 93)
			return undefined;
		if (code >= 65 && code <= 90) hasUpperCase = true;
	}

	if (!hasValidHostTail(value, bracketed, end)) return undefined;

	const hostName = value.slice(start, end);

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
	const headers: Record<string, unknown> = { "content-type": "application/problem+json", vary: "Origin" };
	const origin = request.headers.get("origin");
	if (origin && isRequestOriginAllowed(request)) {
		headers["access-control-allow-origin"] = origin;
		headers["access-control-allow-credentials"] = "true";
	}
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

/**
 * At most one refusal warning per window. The refusal runs at onRequest, before
 * the rate limiter, so an unauthenticated client replaying a refused Host could
 * otherwise force unbounded log records and disk writes. Same window as the
 * rate-limit denial audit.
 */
let lastHostRefusalWarnAt = Number.NEGATIVE_INFINITY;

function shouldWarnHostRefusal(now: number): boolean {
	if (now - lastHostRefusalWarnAt < serverConfig.api.rateLimit.cleanupWindowMs) return false;
	lastHostRefusalWarnAt = now;

	return true;
}

export const hostAllowListMiddleware = new Elysia({ name: "HostAllowList" }).onRequest(({ request }) => {
	if (isRequestHostAccepted(request)) return;

	// The request stops at onRequest, before the request logger middleware can
	// derive its access line, so the refusal is logged here with the Host value.
	if (shouldWarnHostRefusal(Date.now())) {
		logger.warn("Request host is not allowed", {
			host: request.headers.get("host")?.slice(0, 255),
			path: redactCastLinkPath(getNormalizedPathname(request)),
			method: request.method,
			status: MISDIRECTED_STATUS,
			code: HOST_NOT_ALLOWED_CODE,
		});
	}

	return misdirectedResponse(request);
});
