import { afterAll, beforeEach } from "bun:test";

import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";
import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { updateCheckService } from "@/services/updates/update-check.service";

import { stubMethod } from "../helpers/method-stub.helper";
import { installSessionStub, listApiRoutes, prepareSecuritySuite, type RouteEntry, type SendOptions, sendWithin } from "./security.helper";

/**
 * Crash suite: every route receives a series of malformed bodies and query strings.
 * A malformed request may be refused in any way the API documents, but it must
 * never crash the handler (500) and an anonymous caller must never succeed. Error
 * responses must use the JSON error envelope (`statusCode` and `code`).
 *
 * The sweep is split into one file per caller (anonymous, ordinary user,
 * administrator, query strings) so no single file runs for a minute: on a CI
 * runner the whole sweep took 43 seconds, over the shard budget by itself.
 */

export function prepareMalformedInputSuite(): void {
	prepareSecuritySuite();
	const sessionStub = installSessionStub();
	// The admin update check calls GitHub (DNS + fetch); a slow network must not turn a
	// malformed-body sweep into a timeout finding. The route still returns its status view.
	const updateCheckStub = stubMethod(updateCheckService, "checkLatest", async () => undefined);
	// The bulk-reload route ignores the body and reloads every plugin, so each
	// malformed body would run a real reload; under a loaded runner one reload can
	// outlive the sweep's per-request bound. The sweep checks that the handler
	// survives the body, not the lifecycle work, so only the reload is stubbed.
	const pluginReloadStub = stubMethod(pluginManager, "reloadAll", async () => undefined);
	afterAll(() => {
		sessionStub.restore();
		updateCheckStub.restore();
		pluginReloadStub.restore();
	});
	beforeEach(() => invalidateSessionCache());
}

/**
 * The sweep checks what each handler does with a request, not what the rate limiter does: every
 * request starts with a fresh budget. Without that, a route's limiter answers most of its sweep with 429.
 */
export function sweep(ms: number, method: string, path: string, options: SendOptions) {
	clearRateLimitBuckets();

	return sendWithin(ms, method, path, options);
}

export const ANONYMOUS_REFUSALS = new Set([400, 401, 403, 404, 405, 413, 422, 429]);

/**
 * Routes that answer an anonymous caller by design: a sign-out without a session is a no-op, and a
 * device starts quick-connect before anyone is signed in. For these the sweep checks for crashes only.
 */
export const ANONYMOUS_BY_DESIGN = new Set(["POST /v1/auth/logout", "POST /v1/auth/quick-connect/initiate"]);

/** Bodies the JSON parser itself must survive. */
export const MALFORMED_PARSER_BODIES: Array<{ name: string; rawBody: string }> = [
	{ name: "truncated JSON", rawBody: '{"name":' },
	{ name: "JSON null", rawBody: "null" },
	{ name: "JSON array", rawBody: "[]" },
	{ name: "JSON string", rawBody: '"text"' },
	{ name: "JSON number", rawBody: "42" },
	{ name: "nested arrays", rawBody: "[[[[[[[[]]]]]]]]" },
	{ name: "prototype keys", rawBody: '{"__proto__":{"isAdmin":true},"constructor":{"prototype":{"x":1}}}' },
	{ name: "deep object", rawBody: `${'{"a":'.repeat(200)}1${"}".repeat(200)}` },
];

/** Bodies that parse but violate every schema they meet. */
export const MALFORMED_SCHEMA_BODIES: Array<{ name: string; rawBody: string }> = [
	{ name: "numeric overflow", rawBody: '{"limit":1e400,"page":-0,"ids":[1e999]}' },
	{ name: "control characters", rawBody: String.raw`{"name":"a\u0000b\u0007\u001f"}` },
	{ name: "lone surrogate", rawBody: String.raw`{"name":"\uD800"}` },
	{ name: "empty body", rawBody: "" },
	{ name: "binary garbage", rawBody: "\u0000\u0001\u0002 not json �" },
	{ name: "wrong types everywhere", rawBody: '{"id":[],"name":{},"limit":"ten","enabled":"yes","ids":"x","page":null}' },
	{ name: "oversized array", rawBody: JSON.stringify({ ids: Array.from({ length: 3000 }, (_, index) => `id-${index}`) }) },
];

export const MALFORMED_BODIES = [...MALFORMED_PARSER_BODIES, ...MALFORMED_SCHEMA_BODIES];

/** Multipart bodies that never form a valid file upload. */
export const MALFORMED_MULTIPART_BODIES: Array<{ name: string; rawBody: string; headers: Record<string, string> }> = [
	{
		name: "missing boundary",
		rawBody: "not multipart at all",
		headers: { "content-type": "multipart/form-data" },
	},
	{
		name: "truncated part",
		rawBody:
			'--boundary\r\nContent-Disposition: form-data; name="file"; filename="x.bin"\r\nContent-Type: application/octet-stream\r\n\r\nabc',
		headers: { "content-type": "multipart/form-data; boundary=boundary" },
	},
	{
		name: "broken headers",
		rawBody: "--b\r\nnot-a-header\r\n\r\nvalue\r\n--b--\r\n",
		headers: { "content-type": "multipart/form-data; boundary=b" },
	},
];

/** SQL metacharacters in the places a request reaches SQL: values, sort/filter keys, cursors, fields. */
export const SQL_QUERY_STRINGS = [
	"?q=' OR 1=1 --",
	"?q=%27%20UNION%20SELECT%201%20--",
	"?q=%",
	"?q=_",
	"?q=*",
	"?q=[a-z]",
	"?sortBy=id%3B%20DROP%20TABLE%20metadata",
	"?sort=id%3B%20DROP%20TABLE%20metadata",
	"?filter=title%27%3B%20DROP%20TABLE%20metadata%3B%20--",
	"?cursor=%27%20OR%201%3D1%20--",
	"?fields=id%27%2C(select%201)%2C%27",
];

export const QUERY_STRINGS = [
	"?limit=-1",
	"?limit=1e400",
	"?page=0&limit=100000",
	"?cursor=%00%ff",
	"?sort=__proto__",
	`?q=${"x".repeat(4000)}`,
	"?ids=1&ids=2&ids=3",
	"?enabled=maybe",
	...SQL_QUERY_STRINGS,
];

export function isJsonError(response: Response, body: string): boolean {
	const contentType = response.headers.get("content-type") ?? "";
	if (!(contentType.includes("application/json") || contentType.includes("application/problem+json"))) return false;
	try {
		const parsed = JSON.parse(body) as { statusCode?: unknown; code?: unknown };
		return parsed.statusCode === response.status && typeof parsed.code === "string";
	} catch {
		return false;
	}
}

export function bodyRoutes(): RouteEntry[] {
	return listApiRoutes().filter((route) => !["GET", "HEAD", "OPTIONS"].includes(route.method));
}

/**
 * The anonymous sweep over every body route and the given bodies: a malformed request may be
 * refused in any documented way, but it must never crash the handler and an anonymous caller
 * must never succeed. Error responses must use the JSON error envelope.
 */
function anonymousBodyFinding(
	route: RouteEntry,
	malformed: { name: string; rawBody: string },
	response: Response,
	text: string,
): string | undefined {
	const label = `${route.method} ${route.template} [${malformed.name}] anonymous`;
	if (ANONYMOUS_BY_DESIGN.has(`${route.method} ${route.template}`)) {
		return response.status >= 500 ? `${label} -> ${response.status}` : undefined;
	}
	if (!ANONYMOUS_REFUSALS.has(response.status)) return `${label} -> ${response.status} ${text.slice(0, 140)}`;
	if (!isJsonError(response, text) && response.status !== 405) return `${label} error without JSON envelope -> ${response.status}`;

	return undefined;
}

export async function sweepAnonymous(
	bodies: ReadonlyArray<{ name: string; rawBody: string; headers?: Record<string, string> | undefined }>,
): Promise<string[]> {
	const findings: string[] = [];
	for (const route of bodyRoutes()) {
		for (const malformed of bodies) {
			const response = await sweep(5000, route.method, route.path, {
				rawBody: malformed.rawBody,
				...(malformed.headers ? { headers: malformed.headers } : {}),
			});
			if (response === "timeout") {
				findings.push(`${route.method} ${route.template} [${malformed.name}] anonymous: timed out`);
				continue;
			}
			const finding = anonymousBodyFinding(route, malformed, response, await response.text());
			if (finding) findings.push(finding);
		}
	}

	return findings;
}
