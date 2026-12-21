import { afterEach, expect, test } from "bun:test";

import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";

import {
	insertAdminAuditLogs,
	insertSessions,
	insertUsers,
	selectAdminAuditLogs,
	selectSessions,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { revokeSessionsForAdministration } from "./admin-user-sessions.service";

const { client } = useTestDatabase();
const context = { headers: new Headers(), actorUserId: "actor-admin" };

afterEach(() => {
	invalidateSessionCache();
});

test("refuses more than one hundred explicit targets", async () => {
	const userIds = Array.from({ length: 101 }, (_, index) => `user-${index}`);

	await expect(revokeSessionsForAdministration({ ids: userIds }, context)).rejects.toMatchObject({
		category: "validation",
		code: "admin.session_revoke.too_many_targets",
	});
});

test("the banned scope previews only blocked accounts", async () => {
	await insertUsers(client(), [
		{ id: "blocked-1", name: "Blocked", email: "blocked@example.com", emailVerified: true, banned: true },
		{ id: "active-1", name: "Active", email: "active@example.com", emailVerified: true },
	]);

	const result = await revokeSessionsForAdministration({ banned: true, dryRun: true }, context);

	expect(result).toEqual({
		dryRun: true,
		summary: { ok: 0, failed: 0, skipped: 0 },
		matched: 1,
		affected: 1,
		results: [{ id: "blocked-1", status: "wouldApply" }],
	});
});

test("revoking every administrator's sessions keeps the last active administrator", async () => {
	await insertUsers(client(), [
		{ id: "admin-a", name: "A", email: "admin-a@example.com", emailVerified: true, role: "admin" },
		{ id: "admin-b", name: "B", email: "admin-b@example.com", emailVerified: true, role: "admin" },
	]);
	const expiresAt = new Date("2027-01-01T00:00:00Z");
	await insertSessions(client(), [
		{ id: "session-a", userId: "admin-a", token: "token-a", expiresAt },
		{ id: "session-b", userId: "admin-b", token: "token-b", expiresAt },
	]);

	const result = await revokeSessionsForAdministration({ ids: ["admin-a", "admin-b"], excludeSelf: false }, context);

	expect(result.results).toEqual([
		{ id: "admin-a", status: "ok" },
		{ id: "admin-b", status: "skipped", code: "admin.last_admin_protected" },
	]);
	expect((await selectSessions(client())).map((session) => session.id)).toEqual(["session-b"]);
});

test("a dry run writes no audit entry while a real revocation does", async () => {
	await insertUsers(client(), [
		{ id: "actor-admin", name: "Actor", email: "actor@example.com", emailVerified: true, role: "admin" },
		{ id: "target-1", name: "Target", email: "target@example.com", emailVerified: true },
	]);
	await insertAdminAuditLogs(client(), {
		id: "existing-audit",
		action: "create",
		resourceType: "probe",
		resourceId: "probe-1",
		summary: "seeded for the test",
	});

	await revokeSessionsForAdministration({ ids: ["target-1"], dryRun: true }, context);
	expect((await selectAdminAuditLogs(client())).map((entry) => entry.id)).toEqual(["existing-audit"]);

	const revoked = await revokeSessionsForAdministration({ ids: ["target-1"] }, context);
	expect(revoked).toEqual({
		dryRun: false,
		summary: { ok: 1, failed: 0, skipped: 0 },
		matched: 1,
		affected: 1,
		results: [{ id: "target-1", status: "ok" }],
	});
	// Audits are detached writes; let the fire-and-forget insert settle before reading it back.
	await new Promise<void>((resolve) => {
		setTimeout(resolve, 0);
	});
	expect((await selectAdminAuditLogs(client())).map((entry) => entry.resourceType).toSorted()).toEqual(["probe", "user_session"]);
});
