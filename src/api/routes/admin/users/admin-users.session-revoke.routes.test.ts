import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { auth } from "@/integrations/better-auth/better-auth.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";

import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { insertSessions, insertUsers, selectSessions } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { adminUsersRoutes } from "./admin-users.routes";

const ADMIN_HEADERS = { authorization: "Bearer admin", "content-type": "application/json" };
const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminUsersRoutes);
const stubs: MethodStub[] = [];

function post(body: unknown): Request {
	return new Request("http://localhost/admin/sessions/bulk-revoke", {
		method: "POST",
		headers: ADMIN_HEADERS,
		body: JSON.stringify(body),
	});
}

beforeEach(async () => {
	await db.client().insert(schema.users).values({
		id: "revoke-admin",
		name: "revoke-admin",
		email: "revoke-admin@example.com",
		emailVerified: true,
		role: "admin",
	});
	stubs.push(
		stubMethod(auth.api, "getSession", async () => ({
			user: {
				id: "revoke-admin",
				name: "revoke-admin",
				email: "revoke-admin@example.com",
				emailVerified: true,
				role: "admin" as const,
				banned: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			session: { id: "session-revoke-admin" },
		})),
	);
	await insertSessions(db.client(), {
		id: "admin-session",
		userId: "revoke-admin",
		token: "admin-token",
		expiresAt: new Date("2027-01-01T00:00:00Z"),
	});
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

test("a scoped revocation preview matches users by role and revokes nothing", async () => {
	await insertUsers(db.client(), [
		{ id: "user-1", name: "One", email: "one@example.com", emailVerified: true },
		{ id: "user-2", name: "Two", email: "two@example.com", emailVerified: true },
	]);
	await insertSessions(db.client(), [
		{ id: "session-1", userId: "user-1", token: "token-1", expiresAt: new Date("2027-01-01T00:00:00Z") },
		{ id: "session-2", userId: "user-2", token: "token-2", expiresAt: new Date("2027-01-01T00:00:00Z") },
	]);

	const response = await app.handle(post({ role: "user", dryRun: true }));

	expect(response.status).toBe(200);
	const body = await response.json();
	expect(body).toMatchObject({ matched: 2, affected: 2 });
	expect(body.results.map((result: { id: string; status: string }) => [result.id, result.status]).toSorted()).toEqual([
		["user-1", "wouldApply"],
		["user-2", "wouldApply"],
	]);
	expect((await selectSessions(db.client())).map((session) => session.id).toSorted()).toEqual(["admin-session", "session-1", "session-2"]);
});

test("the acting administrator is excluded even when explicitly listed", async () => {
	const response = await app.handle(post({ ids: ["revoke-admin"], excludeSelf: true }));

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		dryRun: false,
		summary: { ok: 0, failed: 0, skipped: 1 },
		matched: 1,
		affected: 0,
		results: [{ id: "revoke-admin", status: "skipped", code: "admin.session_revoke.self_excluded" }],
	});
	expect((await selectSessions(db.client())).map((session) => session.id)).toEqual(["admin-session"]);
});

test("the last administrator keeps their session when self-exclusion is turned off", async () => {
	const response = await app.handle(post({ ids: ["revoke-admin"], excludeSelf: false }));

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		dryRun: false,
		summary: { ok: 0, failed: 0, skipped: 1 },
		matched: 1,
		affected: 0,
		results: [{ id: "revoke-admin", status: "skipped", code: "admin.last_admin_protected" }],
	});
	expect((await selectSessions(db.client())).map((session) => session.id)).toEqual(["admin-session"]);
});

test("ending a session by its id removes only that session and answers 404 for an unknown id", async () => {
	await insertUsers(db.client(), [{ id: "owner-1", name: "owner-1", email: "owner-1@example.com", emailVerified: true, role: "user" }]);
	await insertSessions(db.client(), [
		{ id: "owner-session-a", userId: "owner-1", token: "token-a", expiresAt: new Date("2027-01-01T00:00:00Z") },
		{ id: "owner-session-b", userId: "owner-1", token: "token-b", expiresAt: new Date("2027-01-01T00:00:00Z") },
	]);

	const ended = await app.handle(
		new Request("http://localhost/admin/sessions/owner-session-a", { method: "DELETE", headers: ADMIN_HEADERS }),
	);
	const unknown = await app.handle(
		new Request("http://localhost/admin/sessions/no-such-session", { method: "DELETE", headers: ADMIN_HEADERS }),
	);

	expect(ended.status).toBe(204);
	expect(unknown.status).toBe(404);
	expect((await selectSessions(db.client())).map((session) => session.id).filter((id) => id.startsWith("owner-"))).toEqual([
		"owner-session-b",
	]);
});

test("refuses to end the caller's own current session by id", async () => {
	await insertSessions(db.client(), {
		id: "session-revoke-admin",
		userId: "revoke-admin",
		token: "current-token",
		expiresAt: new Date("2027-01-01T00:00:00Z"),
	});

	const response = await app.handle(
		new Request("http://localhost/admin/sessions/session-revoke-admin", { method: "DELETE", headers: ADMIN_HEADERS }),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "auth.current_session_revoke_forbidden" });
	expect((await selectSessions(db.client())).map((session) => session.id)).toContain("session-revoke-admin");
});
