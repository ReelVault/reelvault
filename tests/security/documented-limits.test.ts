import { afterAll, expect, test } from "bun:test";

import { apiRouter } from "@/api/routes/api.routes";

import { installSessionStub, prepareSecuritySuite, send } from "./security.helper";

/**
 * Every bulk endpoint that documents a maximum size (and most a minimum). Exceeding it must
 * be refused by validation with a 400 before any work starts, for every caller; the
 * limit itself must still be accepted. A route renamed or removed fails here first.
 */

prepareSecuritySuite();

const sessionStub = installSessionStub();
afterAll(() => sessionStub.restore());

const ids = (count: number, prefix = "id") => Array.from({ length: count }, (_, index) => `${prefix}-${index}`);

interface LimitCase {
	method: "POST" | "PUT" | "PATCH" | "DELETE";
	template: string;
	/** Builds the body with `count` items in the field under test. */
	body: (count: number) => Record<string, unknown>;
	/** Set when the route is safe to call with `limit` unknown ids (it changes nothing). */
	acceptsLimit?: boolean;
	role: "admin" | "user";
	max: number;
}

const LIMIT_CASES: LimitCase[] = [
	{
		method: "POST",
		template: "/v1/admin/trickplay/bulk-regenerate",
		body: (count) => ({ scope: "titles", ids: ids(count), force: false }),
		role: "admin",
		max: 50,
	},
	{
		method: "POST",
		template: "/v1/admin/sessions/bulk-revoke",
		body: (count) => ({ ids: ids(count, "user") }),
		role: "admin",
		max: 100,
	},
	{ method: "POST", template: "/v1/media-files/bulk-delete", body: (count) => ({ ids: ids(count) }), role: "admin", max: 50 },
	{ method: "POST", template: "/v1/metadata/bulk-delete", body: (count) => ({ ids: ids(count) }), role: "admin", max: 50 },
	{
		method: "POST",
		template: "/v1/subtitles/bulk-delete",
		body: (count) => ({ ids: ids(count) }),
		acceptsLimit: true,
		role: "admin",
		max: 200,
	},
	{
		method: "POST",
		template: "/v1/admin/live-activity/terminate",
		body: (count) => ({ ids: ids(count, "session"), reason: "limit test" }),
		acceptsLimit: true,
		role: "admin",
		max: 100,
	},
	{
		method: "POST",
		template: "/v1/admin/plugins/bulk-update",
		body: (count) => ({ ids: ids(count, "plugin"), patch: { enabled: true } }),
		role: "admin",
		max: 100,
	},
	{ method: "POST", template: "/v1/episodes/bulk-refresh", body: (count) => ({ ids: ids(count) }), role: "admin", max: 50 },
	// The default list's bulk add/remove is deliberately uncapped (the list itself has no item cap), so there is no limit case.
	{
		method: "POST",
		template: "/v1/me/watched-history/bulk-create",
		body: (count) => ({ ids: ids(count) }),
		role: "user",
		max: 500,
	},
	{
		method: "POST",
		template: "/v1/me/notifications/bulk-delete",
		body: (count) => ({ ids: ids(count) }),
		acceptsLimit: true,
		role: "user",
		max: 200,
	},
];

test.each(LIMIT_CASES)("$method $template refuses $max+1 items as a bad request", async (limit) => {
	const response = await send(limit.method, limit.template, { role: limit.role, body: limit.body(limit.max + 1) });

	expect(response.status).toBe(400);
});

const LIMIT_ACCEPTING_CASES = LIMIT_CASES.filter((limit) => limit.acceptsLimit === true);

test.each(LIMIT_ACCEPTING_CASES)("$method $template accepts exactly $max items", async (limit) => {
	const response = await send(limit.method, limit.template, { role: limit.role, body: limit.body(limit.max) });

	expect(response.status).toBe(200);
});

test("every limit case names a route that still exists", () => {
	// A renamed or removed route would otherwise silently stop testing its limit.
	const registered = new Set(
		apiRouter.routes
			.filter((route) => "method" in route && "path" in route)
			.map((route) => `${String(route.method)} ${String(route.path)}`),
	);
	const stale = LIMIT_CASES.filter((limit) => !registered.has(`${limit.method} ${limit.template}`)).map(
		(limit) => `${limit.method} ${limit.template}`,
	);

	expect(stale).toEqual([]);
});
