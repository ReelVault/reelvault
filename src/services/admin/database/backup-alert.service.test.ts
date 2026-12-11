import { afterEach, beforeAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskTrigger } from "@reelvault/sdk/common";
import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import { notificationsService } from "@/services/notifications/core/notifications.service";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertUsers, selectNotifications } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { backupAlertService } from "./backup-alert.service";
import { databaseBackupService } from "./database-backup.service";

const { client } = useTestDatabase();
// These singletons are shared with other test files in the same process; keep the real implementations.
const originalVerifyBackupFile = databaseMaintenanceRepository.verifyBackupFile;
const realVerifyBackupFile: typeof databaseMaintenanceRepository.verifyBackupFile = (...args) =>
	Reflect.apply(originalVerifyBackupFile, databaseMaintenanceRepository, args);
const originalCreateForAdministrators = notificationsService.createForAdministrators;
const realCreateForAdministrators: typeof notificationsService.createForAdministrators = (...args) =>
	Reflect.apply(originalCreateForAdministrators, notificationsService, args);
const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const MINUTE_MS = 60_000;
const INTERVAL_SCHEDULE: TaskTrigger[] = [{ id: "interval", type: "interval", intervalMinutes: 1 }];
const WEEKLY_SCHEDULE: TaskTrigger[] = [{ id: "weekly", type: "weekly", dayOfWeek: 0, timeOfDay: "01:30" }];
const stubs: Array<{ restore(): void }> = [];
const activeWrites: Array<Promise<number>> = [];
let backupsDir: string;

beforeAll(() => databaseFactory.migrate());

async function flushDetachedWrites(): Promise<void> {
	await Promise.all(activeWrites.splice(0));
}

async function seedVerifiedBackup(at: number): Promise<void> {
	setSystemTime(new Date(at));
	await databaseBackupService.createBackup();
}

beforeEach(async () => {
	setSystemTime(new Date(T0));
	backupsDir = mkdtempSync(join(tmpdir(), "rv-backup-alert-"));
	systemSettingsStore.setParsedRuntimeValue("paths.backups", backupsDir);
	stubs.push(stubMethod(databaseMaintenanceRepository, "verifyBackupFile", realVerifyBackupFile));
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

function stubNoBackupRun(): void {
	stubs.push(stubMethod(databaseBackupService, "getHeartbeat", () => ({ lastRunAt: null, lastSuccessAt: null, lastFailureAt: null })));
}

test("does not alert a fresh server with no backup schedule", async () => {
	stubNoBackupRun();
	await backupAlertService.checkStale(new Date(T0 + 30 * 24 * 60 * MINUTE_MS), []);
	await flushDetachedWrites();

	expect(await selectNotifications(client())).toHaveLength(0);
});

test("does not alert before the backup worker has attempted a run", async () => {
	stubNoBackupRun();
	await backupAlertService.checkStale(new Date(T0 + 30 * 24 * 60 * MINUTE_MS), WEEKLY_SCHEDULE);
	await flushDetachedWrites();

	expect(await selectNotifications(client())).toHaveLength(0);
});

test("alerts once past twice the schedule and again after a verified recovery", async () => {
	await seedVerifiedBackup(T0);

	setSystemTime(new Date(T0 + 2 * MINUTE_MS));
	await backupAlertService.checkStale(new Date(T0 + 2 * MINUTE_MS), INTERVAL_SCHEDULE);
	await flushDetachedWrites();
	expect(await selectNotifications(client())).toHaveLength(0);

	setSystemTime(new Date(T0 + 3 * MINUTE_MS));
	await backupAlertService.checkStale(new Date(T0 + 3 * MINUTE_MS), INTERVAL_SCHEDULE);
	await backupAlertService.checkStale(new Date(T0 + 3 * MINUTE_MS), INTERVAL_SCHEDULE);
	await flushDetachedWrites();

	let rows = await selectNotifications(client());
	expect(rows).toHaveLength(2);
	expect(rows.map((row) => row.userId).toSorted()).toEqual(["admin-1", "admin-2"]);
	for (const row of rows) {
		expect(row.data).toMatchObject({
			code: "backup.stale",
			lastSuccessAt: new Date(T0).toISOString(),
			ageMs: 3 * MINUTE_MS,
			thresholdMs: 2 * MINUTE_MS,
		});
	}

	await seedVerifiedBackup(T0 + 3 * MINUTE_MS);
	setSystemTime(new Date(T0 + 6 * MINUTE_MS));
	await backupAlertService.checkStale(new Date(T0 + 6 * MINUTE_MS), INTERVAL_SCHEDULE);
	await flushDetachedWrites();

	rows = await selectNotifications(client());
	expect(rows).toHaveLength(4);
	for (const row of rows.slice(2)) {
		expect(row.data).toMatchObject({ code: "backup.stale", ageMs: 3 * MINUTE_MS, thresholdMs: 2 * MINUTE_MS });
	}
});
