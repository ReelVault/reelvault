import { afterAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { warnUnknownClientAddressOnce } from "@/api/middleware/http/rate-limit.middleware";
import { apiRouter } from "@/api/routes/api.routes";
import { serverConfig } from "@/config/server/server.config";
import { isRecord } from "@/utils/types/type.utils";

import { installSessionStub, prepareSecuritySuite, type SendOptions, sendWithin } from "./security.helper";

/**
 * Every write route (POST, PUT, PATCH, DELETE) carries its own route budget, so one client cannot spend the
 * whole global budget on a single write endpoint. The `rateLimit` macro attaches the budget as a `beforeHandle`
 * hook; the hook is the only one that consumes the limiter, which is how the route table shows it.
 */

const WRITE_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const LIMITER_CONSUME = "rateLimiter.consume";
const ROUTES_DIR = join(import.meta.dir, "../../src/api/routes");

/**
 * Write routes that deliberately stay on the global budget only, keyed `METHOD /path`, with the reason. Empty today:
 * every write route has its own budget. An entry is removed once its route gets a budget.
 */
const EXEMPT_WRITE_ROUTES: ReadonlyMap<string, string> = new Map<string, string>();

/**
 * Route-budget names that more than one route shares on purpose, with the reason. Any other name that appears
 * in two places fails the key test.
 */
const SHARED_BUDGETS: ReadonlyMap<string, string> = new Map<string, string>([
	["profile-policies-write", "create, update and delete of profile policies draw on one budget"],
	["library-scan", "a whole-library scan and a single-path scan start the same kind of work and share one budget"],
]);

interface RouteEntry {
	method: string;
	path: string;
	hooks: unknown;
}

function isRouteEntry(value: unknown): value is RouteEntry {
	return isRecord(value) && typeof value.method === "string" && typeof value.path === "string" && "hooks" in value;
}

const routeTable: unknown[] = apiRouter.routes;
const routes: RouteEntry[] = routeTable.filter(isRouteEntry);

function routeKey(route: RouteEntry): string {
	return `${route.method} ${route.path}`;
}

function writeRoutes(): RouteEntry[] {
	return routes.filter((route) => WRITE_METHODS.has(route.method));
}

function findRoute(method: string, path: string): RouteEntry {
	const route = routes.find((candidate) => candidate.method === method && candidate.path === path);
	if (!route) throw new Error(`no route ${method} ${path}`);

	return route;
}

/** True when a `beforeHandle` hook of the route is the rate limiter's own budget check. */
function hasOwnBudget(route: RouteEntry): boolean {
	if (!isRecord(route.hooks)) return false;
	const { beforeHandle } = route.hooks;
	const hooks: unknown[] = Array.isArray(beforeHandle) ? beforeHandle : [beforeHandle];

	return hooks.some((hook) => isRecord(hook) && typeof hook.fn === "function" && String(hook.fn).includes(LIMITER_CONSUME));
}

function routeLimitKeysIn(directory: string): string[] {
	const keys: string[] = [];
	for (const name of readdirSync(directory)) {
		const path = join(directory, name);
		if (statSync(path).isDirectory()) {
			keys.push(...routeLimitKeysIn(path));
		} else if (name.endsWith(".routes.ts")) {
			for (const match of readFileSync(path, "utf8").matchAll(/routeLimit\(\s*"([^"]+)"/g)) {
				if (match[1] !== undefined) keys.push(match[1]);
			}
		}
	}

	return keys;
}

describe("route budgets", () => {
	test("gives every write route its own budget unless it is a reviewed exemption", () => {
		const unbudgeted = writeRoutes()
			.filter((route) => !(hasOwnBudget(route) || EXEMPT_WRITE_ROUTES.has(routeKey(route))))
			.map(routeKey);

		expect(unbudgeted).toEqual([]);
	});

	test("lists only exemptions that are real write routes without a budget", () => {
		const stale = [...EXEMPT_WRITE_ROUTES.keys()].filter((key) => {
			const [method = "", path = ""] = key.split(" ");

			return !WRITE_METHODS.has(method) || hasOwnBudget(findRoute(method, path));
		});

		expect(stale).toEqual([]);
	});

	test("reads the budget of a route that carries one", () => {
		expect(hasOwnBudget(findRoute("PATCH", "/v1/me/sessions/current"))).toBe(true);
	});

	test("names each budget once, except the reviewed shared families", () => {
		const counts = new Map<string, number>();
		for (const key of routeLimitKeysIn(ROUTES_DIR)) counts.set(key, (counts.get(key) ?? 0) + 1);
		const shared = [...counts.entries()].filter(([, count]) => count > 1).map(([key]) => key);

		expect(shared.toSorted()).toEqual([...SHARED_BUDGETS.keys()].toSorted());
	});
});

/**
 * The route budget is not just a declaration: after the budget is spent the route
 * answers 429 with the standard envelope, before its handler runs.
 */
describe("route budgets refuse at the HTTP layer", () => {
	prepareSecuritySuite();

	const sessionStub = installSessionStub();
	afterAll(() => sessionStub.restore());

	/** Sends `attempts` allowed requests, then returns the next response, which the caller asserts is the refusal. */
	async function exhaustBudget(method: string, path: string, attempts: number, options: SendOptions): Promise<Response> {
		for (let index = 0; index < attempts; index += 1) {
			const response = await sendWithin(5000, method, path, options);
			if (response === "timeout") throw new Error(`${method} ${path} timed out`);
			expect(response.status).not.toBe(429);
		}
		const refused = await sendWithin(5000, method, path, options);
		if (refused === "timeout") throw new Error(`${method} ${path} timed out`);

		return refused;
	}

	test("login is refused after five attempts in the minute", async () => {
		const refused = await exhaustBudget("POST", "/v1/auth/login", 5, { body: { email: "nobody@example.com", password: "wrong-password" } });

		expect(refused.status).toBe(429);
		expect(await refused.json()).toMatchObject({ code: "rate_limit.exceeded" });
	});

	test("two accounts behind one NAT address keep separate login budgets", async () => {
		const refused = await exhaustBudget("POST", "/v1/auth/login", 5, {
			body: { email: "nat-first@example.com", password: "wrong-password" },
		});
		const otherAccount = await sendWithin(5000, "POST", "/v1/auth/login", {
			body: { email: "nat-second@example.com", password: "wrong-password" },
		});

		expect(refused.status).toBe(429);
		expect(otherAccount).not.toBe("timeout");
		if (otherAccount === "timeout") throw new Error("login timed out");
		expect(otherAccount.status).toBe(401);
	});

	test("two-factor code verification is refused after five attempts in the window", async () => {
		const refused = await exhaustBudget("POST", "/v1/auth/two-factor/verify", 5, { body: { method: "totp", code: "000000" } });

		expect(refused.status).toBe(429);
		expect(await refused.json()).toMatchObject({ code: "rate_limit.exceeded" });
	});

	test("profile switching is refused after ten attempts in the window", async () => {
		const refused = await exhaustBudget("PATCH", "/v1/me/sessions/current", 10, {
			role: "user",
			body: { profileId: "00000000-0000-4000-8000-000000000000" },
		});

		expect(refused.status).toBe(429);
		expect(await refused.json()).toMatchObject({ code: "rate_limit.exceeded" });
	});
});

describe("unknown client address fallback", () => {
	test("warns once per cleanup window instead of on every request", () => {
		const now = Date.now();
		const windowMs = serverConfig.api.rateLimit.cleanupWindowMs;
		warnUnknownClientAddressOnce(now);

		expect(warnUnknownClientAddressOnce(now + 1)).toBe(false);
		expect(warnUnknownClientAddressOnce(now + windowMs + 1)).toBe(true);
	});
});
