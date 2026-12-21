import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { env } from "@/config/env.config";
import { persistRestoreResult, restoreResultPath } from "@/services/admin/database/restore-result.service";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { adminDatabaseRoutes } from "./admin-database.routes";

const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminDatabaseRoutes);
const stubs: Array<{ restore(): void }> = [];
const headers = { authorization: "Bearer admin" };

beforeEach(async () => {
	clearRateLimitBuckets();
	removeTreeSync(restoreResultPath(env.ROOT_DIR));
	await insertUsers(db.client(), {
		id: "admin-1",
		name: "admin-1",
		email: "admin-1@example.com",
		emailVerified: true,
		role: "admin",
	});
	stubs.push(stubSignedInSession("admin-1", "admin"));
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	removeTreeSync(restoreResultPath(env.ROOT_DIR));
});

test("no restore result is a 404 until the restarted server persists one", async () => {
	const response = await app.handle(new Request("http://localhost/admin/database/restore-result", { headers }));

	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({ code: "entity.not_found", params: { entityType: "database_restore_result" } });
});

test("the persisted restore result is shown once and cleared by its acknowledgement", async () => {
	await persistRestoreResult({
		fileName: "nightly.sqlite",
		actorUserId: "setup",
		operationId: "11111111-1111-4111-8111-111111111111",
		outcome: "failed",
		preRestoreBackup: "pre-restore.sqlite",
		preRestoreBackupPath: "/data/backups/pre-restore.sqlite",
		reverted: true,
		fingerprintMismatch: false,
		startedAt: "2026-01-01T11:59:00.000Z",
		durationMs: 5000,
	});

	const shown = await app.handle(new Request("http://localhost/admin/database/restore-result", { headers }));

	expect(shown.status).toBe(200);
	expect(await shown.json()).toMatchObject({
		fileName: "nightly.sqlite",
		outcome: "failed",
		reverted: true,
		durationMs: 5000,
		acknowledged: false,
	});

	const acknowledged = await app.handle(new Request("http://localhost/admin/database/restore-result", { method: "DELETE", headers }));
	expect(acknowledged.status).toBe(200);
	expect(await acknowledged.json()).toEqual({ success: true });

	const afterAck = await app.handle(new Request("http://localhost/admin/database/restore-result", { headers }));
	expect(afterAck.status).toBe(404);
});
