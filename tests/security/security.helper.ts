import { afterAll, beforeAll, beforeEach, setDefaultTimeout } from "bun:test";

import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { apiRouter } from "@/api/routes/api.routes";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { isRecord } from "@/utils/types/type.utils";

import { stubMethod } from "../helpers/method-stub.helper";

/**
 * Shared harness for the security and crash suites. Requests go through the real
 * `/v1` router (domain errors, validation and guards included); only the
 * better-auth session lookup is replaced, so a cookie selects the role:
 *   `better-auth.session_token=admin-token` → administrator,
 *   `better-auth.session_token=user-token`  → ordinary user,
 *   `better-auth.session_token=other-token` → a second ordinary account (isolation between accounts),
 *   no cookie                               → anonymous.
 */

export type Role = "admin" | "user" | "other";

const SESSION_TOKENS: Record<string, Role> = { "admin-token": "admin", "user-token": "user", "other-token": "other" };

const SESSION_TOKEN_COOKIE = /better-auth\.session_token=([^;]+)/;

export interface RouteEntry {
	method: string;
	/** Route template as registered, e.g. `/v1/libraries/:libraryId`. */
	template: string;
	/** Same route with path parameters filled in. */
	path: string;
}

export function sessionPayload(role: Role) {
	const id = `security-${role}`;
	const now = new Date();

	return {
		user: {
			id,
			name: id,
			email: `${id}@example.test`,
			emailVerified: true,
			createdAt: now,
			updatedAt: now,
			role: role === "admin" ? "admin" : "user",
			banned: false,
		},
		session: {
			id: `session-${id}`,
			userId: id,
			token: `${role}-token`,
			expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
			createdAt: now,
			updatedAt: now,
			ipAddress: "127.0.0.1",
			userAgent: "security-suite",
		},
	};
}

/** Replaces the better-auth session lookup; the caller restores it. */
export function installSessionStub() {
	return stubMethod(betterAuthApi, "getSession", ({ headers }: { headers: Headers }) => {
		const cookie = headers.get("cookie") ?? "";
		const match = SESSION_TOKEN_COOKIE.exec(cookie);
		const role = match?.[1] ? SESSION_TOKENS[match[1]] : undefined;

		return role ? sessionPayload(role) : null;
	});
}

interface RawRouteEntry {
	method: string;
	path: string;
	hooks?: unknown;
}

function rawApiRoutes(): RawRouteEntry[] {
	const routes = (apiRouter as unknown as { routes: unknown[] }).routes;

	return routes.filter(
		(route): route is RawRouteEntry =>
			isRecord(route) && typeof route.method === "string" && typeof route.path === "string" && "hooks" in route,
	);
}

function toRouteEntry(route: RawRouteEntry): RouteEntry {
	return {
		method: route.method,
		template: route.path,
		path: route.path.replaceAll(/:[A-Za-z_]+/g, "00000000-0000-4000-8000-000000000000").replaceAll("*", "probe"),
	};
}

function isAdminOnlyHook(route: RawRouteEntry): boolean {
	if (!isRecord(route.hooks)) return false;
	const { beforeHandle } = route.hooks;
	let hooks: unknown[] = [];
	if (Array.isArray(beforeHandle)) hooks = beforeHandle;
	else if (beforeHandle) hooks = [beforeHandle];

	return hooks.some((hook) => {
		if (!isRecord(hook) || typeof hook.fn !== "function") return false;
		const source = String(hook.fn);

		return source.includes("requireAdmin") && source.includes("requireUnlockedAdminProfile");
	});
}

export function listApiRoutes(): RouteEntry[] {
	return rawApiRoutes()
		.map(toRouteEntry)
		.toSorted((left, right) => `${left.method} ${left.template}`.localeCompare(`${right.method} ${right.template}`));
}

/** Every route whose route table carries the `adminOnly` macro, including the routes outside `/v1/admin/`. */
export function listAdminOnlyApiRoutes(): RouteEntry[] {
	return rawApiRoutes()
		.filter(isAdminOnlyHook)
		.map(toRouteEntry)
		.toSorted((left, right) => `${left.method} ${left.template}`.localeCompare(`${right.method} ${right.template}`));
}

export interface SendOptions {
	role?: Role;
	body?: unknown;
	headers?: Record<string, string>;
	/** Raw body text, sent as is (for malformed JSON cases). */
	rawBody?: string;
	/** Leaves the Origin header off, for origin-less client/CSRF cases. */
	omitOrigin?: boolean;
}

export async function send(method: string, path: string, options: SendOptions = {}): Promise<Response> {
	const headers: Record<string, string> = {};
	if (!options.omitOrigin) headers.origin = "http://localhost";
	for (const [key, value] of Object.entries(options.headers ?? {})) {
		if (options.omitOrigin && key.toLowerCase() === "origin") continue;
		headers[key] = value;
	}
	if (options.role) headers.cookie = `better-auth.session_token=${options.role}-token`;
	let body: string | undefined;
	if (options.rawBody !== undefined) {
		body = options.rawBody;
		headers["content-type"] ??= "application/json";
	} else if (options.body !== undefined) {
		body = JSON.stringify(options.body);
		headers["content-type"] ??= "application/json";
	}
	if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(body));

	return await apiRouter.handle(new Request(`http://localhost${path}`, { method, headers, body: body ?? null }));
}

/** Runs `send` but gives up after `ms`, so long-lived streams do not hang a suite. */
export async function sendWithin(ms: number, method: string, path: string, options: SendOptions = {}): Promise<Response | "timeout"> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), ms);
	});
	try {
		return await Promise.race([send(method, path, options), timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * Route-table sweeps issue hundreds of sequential requests. bun's 5 s per-test default
 * was exceeded on the GitHub-hosted runner (sweeps took 7-11 s there, about 1.3 s on a
 * dev machine). A genuine hang still fails: every request stays bounded by `sendWithin`.
 */
const SWEEP_TIMEOUT_MS = 60_000;

/** Prepares the database schema, a clean session cache and sweep-sized timeouts before every security test file. */
export function prepareSecuritySuite(): void {
	setDefaultTimeout(SWEEP_TIMEOUT_MS);
	beforeAll(() => {
		databaseFactory.migrate();
		invalidateSessionCache();
	});
	// Every request in this suite arrives from the same unknown address, so budgets must not carry over.
	beforeEach(() => {
		clearRateLimitBuckets();
		invalidateSessionCache();
		// Another file in the same process can leave a gated-account verdict cached for a shared test user.
		profilesRepository.invalidateAllCached();
	});
	// The last case of a suite leaves its budgets spent. The next file in the same run starts clean.
	afterAll(() => {
		clearRateLimitBuckets();
	});
}
