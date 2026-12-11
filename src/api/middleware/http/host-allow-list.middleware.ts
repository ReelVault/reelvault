import { isIP } from "node:net";
import { Elysia } from "elysia";
import { applySecurityHeaders } from "@/api/middleware/security/security-headers.utils";
import { problemDetails } from "@/api/utils/problem-details.utils";
import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { redactCastLinkPath } from "@/modules/streaming/cast/cast-token.utils";
import { getNormalizedPathname, normalizeHttpUrl } from "@/utils/http/http.utils";

const BRACKETS_PATTERN = /^\[|\]$/g;
const MISDIRECTED_STATUS = 421;
const HOST_NOT_ALLOWED_CODE = "network.host_not_allowed";

/** The host name a Host header or a configured host entry names: no port, no IPv6 brackets, lower case. Undefined when it does not parse. */
function hostNameOf(value: string): string | undefined {
	try {
		return new URL(`http://${value}`).hostname.replaceAll(BRACKETS_PATTERN, "");
	} catch {
		return undefined;
	}
}

function publicUrlHostName(): string | undefined {
	if (!env.APP_PUBLIC_URL) return undefined;

	try {
		return normalizeHttpUrl(env.APP_PUBLIC_URL).hostname.replaceAll(BRACKETS_PATTERN, "");
	} catch {
		return undefined;
	}
}

function isHostListed(hostName: string, allowedHosts: readonly string[]): boolean {
	if (isIP(hostName) !== 0 || hostName === "localhost") return true;
	if (hostName === publicUrlHostName()) return true;

	return allowedHosts.some((entry) => hostNameOf(entry.trim()) === hostName);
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
	const allowedHosts = serverConfig.network.allowedHosts;
	if (allowedHosts.length === 0) return true;

	const hostHeader = request.headers.get("host");
	const hostName = hostHeader === null ? undefined : hostNameOf(hostHeader);

	return hostName !== undefined && isHostListed(hostName, allowedHosts);
}

export const hostAllowListMiddleware = new Elysia({ name: "HostAllowList" }).onRequest(({ request }) =>
	isRequestHostAccepted(request) ? undefined : misdirectedResponse(request),
);
