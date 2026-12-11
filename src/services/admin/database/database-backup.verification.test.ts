import { afterEach, beforeAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import { notificationsService } from "@/services/notifications/core/notifications.service";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertUsers, selectNotifications } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { databaseBackupService } from "./database-backup.service";

const { client } = useTestDatabase();
// Captured before any test installs a stub: other test files share this process and may hold one of these methods.
const originalVerifyBackupFile = databaseMaintenanceRepository.verifyBackupFile;
const realVerifyBackupFile: typeof databaseMaintenanceRepository.verifyBackupFile = (...args) =>
	Reflect.apply(originalVerifyBackupFile, databaseMaintenanceRepository, args);
const originalCreateForAdministrators = notificationsService.createForAdministrators;
const realCreateForAdministrators: typeof notificationsService.createForAdministrators = (...args) =>
	Reflect.apply(originalCreateForAdministrators, notificationsService, args);
const FIXED_NOW = Date.parse("2026-01-01T12:00:00.000Z");
const stubs: Array<{ restore(): void }> = [];
const activeWrites: Array<Promise<number>> = [];
let backupsDir: string;

beforeAll(() => databaseFactory.migrate());

async function flushDetachedWrites(): Promise<void> {
	await Promise.all(activeWrites.splice(0));
}

beforeEach(async () => {
	setSystemTime(new Date(FIXED_NOW));
	backupsDir = mkdtempSync(join(tmpdir(), "rv-backup-verify-"));
	systemSettingsStore.setParsedRuntimeValue("paths.backups", backupsDir);
	stubs.push(
		stubMethod(notificationsService, "createForAdministrators", (notification, options) => {
			const write = realCreateForAdministrators(notification, options);
			activeWrites.push(write);

			return write;
		}),
	);
	await insertUsers(client(), [
		{ id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" },
		{ id: "admin-2", name: "Second admin", email: "second@example.com", emailVerified: true, role: "admin" },
	]);
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	activeWrites.length = 0;
	systemSettingsStore.deleteRuntimeValues(["paths.backups"]);
	removeTreeSync(backupsDir);
	setSystemTime();
});

test("reports a failed backup verification once across retries", async () => {
	stubs.push(stubMethod(databaseMaintenanceRepository, "verifyBackupFile", () => false));

	await expect(databaseBackupService.createBackup()).rejects.toMatchObject({ code: "backup.verification_failed" });
	await expect(databaseBackupService.createBackup()).rejects.toMatchObject({ code: "backup.verification_failed" });
	await flushDetachedWrites();

	const rows = await selectNotifications(client());
	expect(rows).toHaveLength(2);
	expect(rows).toMatchObject([
		{
			userId: "admin-1",
			type: "backup_verification_failed",
			data: { code: "backup.verification_failed", failure: "quick_check", reason: "quick_check" },
		},
		{
			userId: "admin-2",
			type: "backup_verification_failed",
			data: { code: "backup.verification_failed", failure: "quick_check", reason: "quick_check" },
		},
	]);
});

test("records the run and the verified success of a backup", async () => {
	stubs.push(stubMethod(databaseMaintenanceRepository, "verifyBackupFile", realVerifyBackupFile));
	const backup = await databaseBackupService.createBackup();

	try {
		expect(databaseBackupService.getHeartbeat()).toEqual({
			lastRunAt: new Date(FIXED_NOW).toISOString(),
			lastSuccessAt: new Date(FIXED_NOW).toISOString(),
			lastFailureAt: null,
		});
	} finally {
		await databaseBackupService.deleteBackup(backup.fileName);
	}
});
