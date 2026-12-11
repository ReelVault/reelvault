import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { insertProfilePolicies, insertProfiles, insertUsers, selectProfiles } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { adminProfilePoliciesRoutes } from "./admin-profile-policies.routes";

const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminProfilePoliciesRoutes);
const stubs: MethodStub[] = [];

function call(method: string, path: string, body?: unknown): Promise<Response> {
	return app.handle(
		new Request(`http://localhost/admin${path}`, {
			method,
			headers: { authorization: "Bearer admin", "content-type": "application/json" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		}),
	);
}

beforeEach(async () => {
	clearRateLimitBuckets();
	await insertUsers(db.client(), { id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });
	stubs.push(stubSignedInSession("admin-1", "admin"));
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

afterAll(clearRateLimitBuckets);

test("creates a policy with normalized rules and lists it with its profile count", async () => {
	const created = await call("POST", "/profile-policies", {
		name: " Kids ",
		rules: { "content.restrictRatings": true, "content.allowedRatings": [" G", "PG", "G"], "profiles.lockSwitching": true },
	});
	const policy = (await created.json()) as { id: string };
	await insertProfiles(db.client(), { id: "kid", userId: "admin-1", name: "Kid", policyId: policy.id });
	const listed = await call("GET", "/profile-policies");

	expect(created.status).toBe(201);
	expect(await listed.json()).toMatchObject([
		{
			name: "Kids",
			profileCount: 1,
			rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "profiles.lockSwitching": true },
		},
	]);
});

test("the admin policy list returns a stored policy in its wire shape", async () => {
	await insertProfilePolicies(db.client(), {
		id: "policy-kids",
		name: "Kids",
		description: "Under 12",
		rules: { "content.restrictRatings": true },
		createdAt: new Date("2026-01-01T00:00:00.000Z"),
		updatedAt: new Date("2026-01-02T03:04:05.000Z"),
	});
	await insertProfiles(db.client(), { id: "kid", userId: "admin-1", name: "Kid", policyId: "policy-kids" });

	const response = await call("GET", "/profile-policies");

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual([
		{
			id: "policy-kids",
			name: "Kids",
			description: "Under 12",
			rules: { "content.restrictRatings": true },
			profileCount: 1,
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-02T03:04:05.000Z",
		},
	]);
});

test("refuses an unknown rule key and stores nothing", async () => {
	const response = await call("POST", "/profile-policies", { name: "Typo", rules: { "playback.blok": true } });

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "profile_policy.rule_unknown" });
	expect(await (await call("GET", "/profile-policies")).json()).toEqual([]);
});

test("a rule patched to null returns to its default and other rules stay", async () => {
	await insertProfilePolicies(db.client(), { id: "p1", name: "Strict", rules: { "playback.block": true, "downloads.block": true } });

	const response = await call("PATCH", "/profile-policies/p1", { rules: { "playback.block": null } });

	expect(response.status).toBe(200);
	expect(((await response.json()) as { rules: unknown }).rules).toEqual({ "downloads.block": true });
});

test("deleting a policy releases its profiles and reports how many", async () => {
	await insertProfilePolicies(db.client(), { id: "p1", name: "Kids", rules: { "playback.block": true } });
	await insertProfiles(db.client(), [
		{ id: "kid-1", userId: "admin-1", name: "Kid 1", policyId: "p1" },
		{ id: "kid-2", userId: "admin-1", name: "Kid 2", policyId: "p1" },
	]);

	const response = await call("DELETE", "/profile-policies/p1");

	expect(await response.json()).toEqual({ success: true, releasedProfiles: 2 });
	expect((await selectProfiles(db.client())).map((row) => row.policyId)).toEqual([null, null]);
});
