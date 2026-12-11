import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { auth } from "@/integrations/better-auth/better-auth.config";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { databaseRestoreService } from "@/services/admin/database/database-restore.service";
import { clearConfirmations } from "@/services/admin/database/maintenance-confirmation.service";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { selectAdminAuditLogs } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../../tests/helpers/wait.helper";
import { adminDatabaseRoutes } from "./admin-database.routes";

const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminDatabaseRoutes);
const stubs: Array<{ restore(): void }> = [];
const headers = { authorization: "Bearer admin" };
const OPERATION_ID_PATTERN = /^[0-9a-f-]{36}$/;
let backupsDir: string;
let originalBackupsDir: string;

const restoreResult = {
	success: true,
	restarting: true,
	restoredFrom: "restored.sqlite",
	preRestoreBackup: "pre-restore.sqlite",
	manifestStatus: "valid" as const,
};

beforeAll(() => databaseFactory.migrate());

beforeEach(async () => {
	backupsDir = mkdtempSync(join(tmpdir(), "rv-restore-confirmation-"));
	originalBackupsDir = serverConfig.paths.backups;
	systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
	clearRateLimitBuckets();
	clearConfirmations();
	await db.client().insert(schema.users).values({
		id: "admin-1",
		name: "admin-1",
		email: "admin-1@example.com",
		emailVerified: true,
		role: "admin",
	});
	const user = {
		id: "admin-1",
		name: "admin-1",
		email: "admin-1@example.com",
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
		role: "admin",
		banned: false,
	};
	stubs.push(stubMethod(auth.api, "getSession", async () => ({ user, session: { id: "session-1" } })));
	stubs.push(stubMethod(databaseRestoreService, "restore", async () => restoreResult));
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.setRuntimeValue("paths.backups", originalBackupsDir);
	removeTreeSync(backupsDir);
	clearConfirmations();
});

async function post(path: string, body: object): Promise<Response> {
	return await app.handle(
		new Request(`http://localhost/admin${path}`, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
	);
}

async function createBackupName(): Promise<string> {
	const response = await post("/database/backups", {});
	const backup = (await response.json()) as { fileName: string };

	return backup.fileName;
}

async function preview(fileName: string, force = false): Promise<{ confirmToken: string; operationId: string; expiresAt: string }> {
	const response = await post("/database/restore", { fileName, force });
	expect(response.status).toBe(200);

	return (await response.json()) as { confirmToken: string; operationId: string; expiresAt: string };
}

test("a preview issues a restore token for the acting admin and stays un-audited", async () => {
	const fileName = await createBackupName();
	const response = await post("/database/restore", { fileName });

	expect(response.status).toBe(200);
	const body = (await response.json()) as {
		fileName: string;
		manifestStatus: string;
		confirmToken: string;
		operationId: string;
		expiresAt: string;
	};
	expect(body.fileName).toBe(fileName);
	expect(body.manifestStatus).toBe("valid");
	expect(body.confirmToken.startsWith("rv1.database-restore.")).toBe(true);
	expect(body.operationId).toMatch(OPERATION_ID_PATTERN);
	expect(body.expiresAt).toBe(new Date(body.expiresAt).toISOString());
	expect((await selectAdminAuditLogs(db.client())).some((row) => row.resourceType === "database_restore")).toBe(false);
});

test("a restore without a confirmation token is refused with the confirmation error code", async () => {
	const fileName = await createBackupName();
	const response = await post("/database/restore", { dryRun: false, fileName });

	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "maintenance.confirmation_required" });
});

test("a confirmed restore returns the queued result and records the admin and operation", async () => {
	const fileName = await createBackupName();
	const confirmation = await preview(fileName);
	const response = await post("/database/restore", { dryRun: false, fileName, confirmToken: confirmation.confirmToken });

	expect(response.status).toBe(202);
	expect(await response.json()).toEqual(restoreResult);
	await waitFor(async () => (await selectAdminAuditLogs(db.client())).some((row) => row.resourceType === "database_restore"));
	expect((await selectAdminAuditLogs(db.client())).find((row) => row.resourceType === "database_restore")).toMatchObject({
		action: "update",
		resourceId: fileName,
		actorUserId: "admin-1",
		afterJson: JSON.stringify({ restarting: true, operationId: confirmation.operationId }),
	});
});

test("changing the requested force invalidates the preview token", async () => {
	const fileName = await createBackupName();
	const confirmation = await preview(fileName, false);
	const response = await post("/database/restore", { dryRun: false, fileName, confirmToken: confirmation.confirmToken, force: true });

	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "maintenance.token_state_changed" });
	expect((await selectAdminAuditLogs(db.client())).some((row) => row.resourceType === "database_restore")).toBe(false);
});

test("a consumed restore token cannot authorize a second restore", async () => {
	const fileName = await createBackupName();
	const confirmation = await preview(fileName);
	expect((await post("/database/restore", { dryRun: false, fileName, confirmToken: confirmation.confirmToken })).status).toBe(202);

	const second = await post("/database/restore", { dryRun: false, fileName, confirmToken: confirmation.confirmToken });

	expect(second.status).toBe(409);
	expect(await second.json()).toMatchObject({ code: "maintenance.invalid_token" });
});
