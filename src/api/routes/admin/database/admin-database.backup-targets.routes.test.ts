import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { systemSettingsStore } from "@/config/system-settings.store";
import { auth } from "@/integrations/better-auth/better-auth.config";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { BACKUP_TARGETS_SETTING_KEY } from "@/services/admin/database/backup-targets/backup-targets.validator";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { selectAdminAuditLogs } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../../tests/helpers/wait.helper";
import { adminDatabaseRoutes } from "./admin-database.routes";

const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminDatabaseRoutes);
const headers = { authorization: "Bearer admin" };
const stubs: Array<{ restore(): void }> = [];
let targetDir: string;

beforeAll(() => databaseFactory.migrate());

beforeEach(async () => {
	clearRateLimitBuckets();
	targetDir = mkdtempSync(join(tmpdir(), "rv-targets-routes-"));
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
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.deleteRuntimeValues([BACKUP_TARGETS_SETTING_KEY]);
	removeTreeSync(targetDir);
});

test("listing targets never returns a stored secret", async () => {
	systemSettingsStore.setRuntimeValue(
		BACKUP_TARGETS_SETTING_KEY,
		JSON.stringify([
			{
				id: "cloud",
				type: "s3",
				endpoint: "https://s3.example.com",
				bucket: "rv",
				region: "eu",
				accessKeyId: "key",
				secretAccessKey: "super-secret-key",
				prefix: "",
				pathStyle: true,
				retentionCount: 4,
			},
		]),
	);

	const response = await app.handle(new Request("http://localhost/admin/backups/targets", { headers }));
	const body = await response.text();

	expect(response.status).toBe(200);
	expect(JSON.parse(body)[0].target).toMatchObject({ id: "cloud", secretAccessKey: "***" });
	expect(body.includes("super-secret-key")).toBe(false);
});

test("testing an unknown target answers with the stable not-found code", async () => {
	systemSettingsStore.setRuntimeValue(BACKUP_TARGETS_SETTING_KEY, "[]");

	const response = await app.handle(new Request("http://localhost/admin/backups/targets/missing/test", { method: "POST", headers }));
	const body = (await response.json()) as { code: string };

	expect(response.status).toBe(404);
	expect(body.code).toBe("backup.target_not_found");
});

test("testing a local target audits the action", async () => {
	systemSettingsStore.setRuntimeValue(
		BACKUP_TARGETS_SETTING_KEY,
		JSON.stringify([{ id: "nas", type: "local", dir: targetDir, retentionCount: 2 }]),
	);

	const response = await app.handle(new Request("http://localhost/admin/backups/targets/nas/test", { method: "POST", headers }));
	const body = (await response.json()) as { id: string; ok: boolean; code: string | null; fileName: string | null };

	expect(response.status).toBe(200);
	expect(body).toEqual({ id: "nas", ok: true, code: null, fileName: null });
	await waitFor(async () => (await selectAdminAuditLogs(db.client())).some((row) => row.resourceId === "nas"));
	const audit = (await selectAdminAuditLogs(db.client())).find((row) => row.resourceId === "nas");
	expect(audit).toMatchObject({ action: "update", resourceType: "backup_target", summary: "origin: test", actorUserId: "admin-1" });
});
