import { afterEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";

import { stubNoProfileSessionLocks, stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../tests/helpers/method-stub.helper";
import { insertUsers, selectAdminAuditLogs } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { authMiddleware } from "./auth.middleware";

const db = useTestDatabase();
const stubs: MethodStub[] = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

const app = new Elysia()
	.use(domainErrorsMiddleware)
	.use(authMiddleware)
	.get("/admin", () => ({ ok: true }), { adminOnly: true });

test("records a non-admin's refused admin access in the audit log with client metadata", async () => {
	await insertUsers(db.client(), { id: "user-1", name: "User", email: "user@example.com", emailVerified: true });
	stubs.push(stubNoProfileSessionLocks(), stubSignedInSession("user-1", "user"));

	const response = await app.handle(
		new Request("http://localhost/admin", {
			headers: {
				cookie: "better-auth.session_token=abc",
				"x-reelvault-client-ip": "198.51.100.5",
				"x-request-id": "req-denied",
				"user-agent": "audit-test",
			},
		}),
	);

	expect(response.status).toBe(403);
	await waitFor(async () => (await selectAdminAuditLogs(db.client())).length === 1);
	const rows = await selectAdminAuditLogs(db.client());
	expect(rows).toMatchObject([
		{
			resourceType: "auth.admin_access",
			resourceId: "user-1",
			actorUserId: "user-1",
			requestId: "req-denied",
			ipAddress: "198.51.100.5",
			userAgent: "audit-test",
		},
	]);
	expect(JSON.parse(rows[0]?.afterJson ?? "{}")).toEqual({ outcome: "denied", code: "auth.admin_required" });
});
