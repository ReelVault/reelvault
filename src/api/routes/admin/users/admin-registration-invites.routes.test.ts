import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { authRoutes } from "@/api/routes/v1/auth/auth.routes";
import { systemSettingsStore } from "@/config/system-settings.store";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { insertUsers, selectAdminAuditLogs, selectRegistrationInvites } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../../tests/helpers/wait.helper";
import { adminRegistrationInvitesRoutes } from "./admin-registration-invites.routes";

const db = useTestDatabase();
const adminApp = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminRegistrationInvitesRoutes);
const authApp = new Elysia().use(domainErrorsMiddleware).use(authRoutes);
const stubs: MethodStub[] = [];
/** 24 random bytes, base64url-encoded. */
const INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;

const REGISTERED_USER = {
	id: "registered-user",
	name: "New User",
	email: "new@example.com",
	emailVerified: true,
	image: null,
	role: "user",
	twoFactorEnabled: false,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
};

const ADMIN_HEADERS: Record<string, string> = { authorization: "Bearer admin" };

function issueRequest(headers: Record<string, string> = ADMIN_HEADERS): Request {
	return new Request("http://localhost/admin/registration-invites", { method: "POST", headers });
}

function registerRequest(inviteToken?: string): Request {
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (inviteToken !== undefined) headers["x-registration-invite"] = inviteToken;

	return new Request("http://localhost/auth/register", {
		method: "POST",
		headers,
		body: JSON.stringify({ email: "new@example.com", password: "correct-horse-battery", username: "New User" }),
	});
}

beforeEach(async () => {
	clearRateLimitBuckets();
	await insertUsers(db.client(), { id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });
	systemSettingsStore.setRuntimeValue("auth.registrationMode", "invite");
	systemSettingsStore.setRuntimeValue("auth.registrationInviteTtlHours", 24);
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.clearRuntimeValues();
});

afterAll(clearRateLimitBuckets);

test("an unauthenticated caller cannot issue a registration invite", async () => {
	const response = await adminApp.handle(issueRequest({}));

	expect(response.status).toBe(401);
});

test("a non-administrator cannot issue a registration invite", async () => {
	stubs.push(stubSignedInSession("user-1", "user"));

	const response = await adminApp.handle(issueRequest());

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "auth.admin_required" });
});

test("an administrator issues an invite that registers one account and is then spent", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const issued = await adminApp.handle(issueRequest());

	expect(issued.status).toBe(200);
	const invite = (await issued.json()) as { token: string; expiresInHours: number };
	expect(invite.expiresInHours).toBe(24);
	expect(invite.token).toMatch(INVITE_TOKEN_PATTERN);

	await waitFor(async () => (await selectAdminAuditLogs(db.client())).some((row) => row.resourceType === "registration-invite"));
	const [inviteRow] = await selectRegistrationInvites(db.client());
	expect(inviteRow?.tokenHash).toBe(createHash("sha256").update(invite.token).digest("hex"));
	const audit = (await selectAdminAuditLogs(db.client())).find((row) => row.resourceType === "registration-invite");
	expect(audit).toMatchObject({ action: "create", actorUserId: "admin-1", resourceId: inviteRow?.id });

	stubs.push(stubMethod(betterAuthApi, "signUpEmail", async () => Response.json({ token: null, user: REGISTERED_USER })));
	const registered = await authApp.handle(registerRequest(invite.token));
	expect(registered.status).toBe(200);

	const replay = await authApp.handle(registerRequest(invite.token));
	expect(replay.status).toBe(403);
	expect(await replay.json()).toMatchObject({ code: "auth.registration_invite_invalid" });
});

test("the invite list shows unused invites without their token and a withdrawn invite stops registering", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const issued = (await (await adminApp.handle(issueRequest())).json()) as { id: string; token: string };

	const listed = await adminApp.handle(new Request("http://localhost/admin/registration-invites", { headers: ADMIN_HEADERS }));
	const page = (await listed.json()) as { total: number; data: Array<Record<string, unknown>> };

	expect(listed.status).toBe(200);
	expect(page.total).toBe(1);
	expect(page.data[0]).toMatchObject({ id: issued.id, createdByUserId: "admin-1" });
	expect(page.data[0]).not.toHaveProperty("token");

	const withdrawn = await adminApp.handle(
		new Request(`http://localhost/admin/registration-invites/${issued.id}`, { method: "DELETE", headers: ADMIN_HEADERS }),
	);
	const again = await adminApp.handle(
		new Request(`http://localhost/admin/registration-invites/${issued.id}`, { method: "DELETE", headers: ADMIN_HEADERS }),
	);
	const refused = await authApp.handle(registerRequest(issued.token));

	expect(withdrawn.status).toBe(204);
	expect(again.status).toBe(404);
	expect(await again.json()).toMatchObject({ code: "auth.registration_invite_not_found" });
	expect(refused.status).toBe(403);
	expect(await refused.json()).toMatchObject({ code: "auth.registration_invite_invalid" });
});
