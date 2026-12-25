import { afterEach, beforeAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { TaskTrigger } from "@reelvault/sdk/common";

import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import { adminFailureNotificationService } from "@/services/admin/dashboard/admin-failure-notification.service";
import { notificationsService } from "@/services/notifications/core/notifications.service";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertUsers, selectNotifications } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { backupAlertService } from "./backup-alert.service";
import { backupManifestPath } from "./backup-manifest.utils";
import { databaseBackupService } from "./database-backup.service";

const { client } = useTestDatabase();
// These singletons are shared with other test files in the same process; keep the real implementations.
const originalVerifyBackupFile = databaseMaintenanceRepository.verifyBackupFile;
const realVerifyBackupFile: typeof databaseMaintenanceRepository.verifyBackupFile = (...args) =>
	Reflect.apply(originalVerifyBackupFile, databaseMaintenanceRepository, args);
const originalCreateForAdministrators = notificationsService.createForAdministrators;
const realCreateForAdministrators: typeof notificationsService.createForAdministrators = (...args) =>
	Reflect.apply(originalCreateForAdministrators, notificationsService, args);
const originalListBackups = databaseBackupService.listBackups;
const realListBackups: typeof databaseBackupService.listBackups = (...args) =>
	Reflect.apply(originalListBackups, databaseBackupService, args);
const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const MINUTE_MS = 60_000;
const INTERVAL_SCHEDULE: TaskTrigger[] = [{ id: "interval", type: "interval", intervalMinutes: 1 }];
const WEEKLY_SCHEDULE: TaskTrigger[] = [{ type: "weekly", id: "weekly", dayOfWeek: 0, timeOfDay: "01:30" }];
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

/** Seeds a verified backup and pins its file mtime, which is what a listing reports as createdAt. */
async function seedBackupAt(at: number, mtimeMs: number): Promise<string> {
	const before = new Set(readdirSync(backupsDir).filter((name) => name.endsWith(".sqlite")));
	await seedVerifiedBackup(at);
	const created = readdirSync(backupsDir).filter((name) => name.endsWith(".sqlite") && !before.has(name));
	for (const name of created) {
		utimesSync(join(backupsDir, name), new Date(mtimeMs), new Date(mtimeMs));
	}

	return created[0] ?? "";
}

function stubHeartbeat(heartbeat: { lastRunAt: string | null; lastSuccessAt: string | null; lastFailureAt: string | null }): void {
	stubs.push(stubMethod(databaseBackupService, "getHeartbeat", () => ({ ...heartbeat })));
}

function stubCountingListBackups(counter: { calls: number }): void {
	stubs.push(
		stubMethod(databaseBackupService, "listBackups", () => {
			counter.calls++;

			return realListBackups();
		}),
	);
}

beforeEach(async () => {
	setSystemTime(new Date(T0));
	// The alert dedup cache is process-wide; a stale alert from another case must not swallow this one's.
	adminFailureNotificationService.clearBackupAlerts();
	backupsDir = mkdtempSync(join(tmpdir(), "rv-backup-alert-"));
	systemSettingsStore.setParsedRuntimeValue("paths.backups", backupsDir);
	const collaboratorStubs = [
		stubMethod(databaseMaintenanceRepository, "verifyBackupFile", realVerifyBackupFile),
		stubMethod(notificationsService, "createForAdministrators", (notification, options) => {
			const write = realCreateForAdministrators(notification, options);
			activeWrites.push(write);

			return write;
		}),
	];
	for (const stub of collaboratorStubs) stubs.push(stub);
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

test("lists the backups directory once for repeated ticks of one failed run", async () => {
	await seedBackupAt(T0, T0);
	stubHeartbeat({
		lastRunAt: new Date(T0 + 11 * MINUTE_MS).toISOString(),
		lastSuccessAt: null,
		lastFailureAt: new Date(T0 + 11 * MINUTE_MS).toISOString(),
	});
	const counter = { calls: 0 };
	stubCountingListBackups(counter);

	await backupAlertService.checkStale(new Date(T0 + MINUTE_MS), INTERVAL_SCHEDULE);
	await flushDetachedWrites();
	expect(await selectNotifications(client())).toHaveLength(0);

	await backupAlertService.checkStale(new Date(T0 + 3 * MINUTE_MS), INTERVAL_SCHEDULE);
	await backupAlertService.checkStale(new Date(T0 + 3 * MINUTE_MS), INTERVAL_SCHEDULE);
	await flushDetachedWrites();

	const rows = await selectNotifications(client());
	expect(rows).toHaveLength(2);
	for (const row of rows) {
		expect(row.data).toMatchObject({
			code: "backup.stale",
			lastSuccessAt: new Date(T0).toISOString(),
			ageMs: 3 * MINUTE_MS,
			thresholdMs: 2 * MINUTE_MS,
		});
	}
	expect(counter.calls).toBe(1);
});

test("anchors a failed run with no backup on the run itself, listing once", async () => {
	stubHeartbeat({
		lastRunAt: new Date(T0 + 21 * MINUTE_MS).toISOString(),
		lastSuccessAt: null,
		lastFailureAt: new Date(T0 + 21 * MINUTE_MS).toISOString(),
	});
	const counter = { calls: 0 };
	stubCountingListBackups(counter);

	await backupAlertService.checkStale(new Date(T0 + 22 * MINUTE_MS), INTERVAL_SCHEDULE);
	await flushDetachedWrites();
	expect(await selectNotifications(client())).toHaveLength(0);

	await backupAlertService.checkStale(new Date(T0 + 24 * MINUTE_MS), INTERVAL_SCHEDULE);
	await backupAlertService.checkStale(new Date(T0 + 24 * MINUTE_MS), INTERVAL_SCHEDULE);
	await flushDetachedWrites();

	const rows = await selectNotifications(client());
	expect(rows).toHaveLength(2);
	for (const row of rows) {
		expect(row.data).toMatchObject({
			code: "backup.stale",
			lastSuccessAt: null,
			ageMs: null,
			thresholdMs: 2 * MINUTE_MS,
		});
	}
	expect(counter.calls).toBe(1);
});

test("rechecks the backups directory when the heartbeat advances to a newer run", async () => {
	await seedBackupAt(T0, T0);
	const heartbeat = {
		lastRunAt: new Date(T0 + 31 * MINUTE_MS).toISOString(),
		lastSuccessAt: null,
		lastFailureAt: new Date(T0 + 31 * MINUTE_MS).toISOString(),
	};
	stubHeartbeat(heartbeat);
	const counter = { calls: 0 };
	stubCountingListBackups(counter);

	await backupAlertService.checkStale(new Date(T0 + 33 * MINUTE_MS), INTERVAL_SCHEDULE);
	await flushDetachedWrites();
	expect(await selectNotifications(client())).toHaveLength(2);

	await seedBackupAt(T0 + 33 * MINUTE_MS + 30_000, T0 + 33 * MINUTE_MS + 30_000);
	heartbeat.lastRunAt = new Date(T0 + 34 * MINUTE_MS).toISOString();
	heartbeat.lastFailureAt = new Date(T0 + 34 * MINUTE_MS).toISOString();

	await backupAlertService.checkStale(new Date(T0 + 35 * MINUTE_MS), INTERVAL_SCHEDULE);
	await flushDetachedWrites();
	expect(await selectNotifications(client())).toHaveLength(2);

	await backupAlertService.checkStale(new Date(T0 + 36 * MINUTE_MS), INTERVAL_SCHEDULE);
	await flushDetachedWrites();

	const rows = await selectNotifications(client());
	expect(rows).toHaveLength(4);
	for (const row of rows.slice(2)) {
		expect(row.data).toMatchObject({
			code: "backup.stale",
			lastSuccessAt: new Date(T0 + 33 * MINUTE_MS + 30_000).toISOString(),
			ageMs: 150_000,
			thresholdMs: 2 * MINUTE_MS,
		});
	}
	expect(counter.calls).toBe(2);
});

test("falls back to the older backup after the newest is pruned and a new run starts", async () => {
	await seedBackupAt(T0 + 40 * MINUTE_MS, T0 + 40 * MINUTE_MS);
	const newest = await seedBackupAt(T0 + 50 * MINUTE_MS, T0 + 50 * MINUTE_MS);
	const heartbeat = {
		lastRunAt: new Date(T0 + 51 * MINUTE_MS).toISOString(),
		lastSuccessAt: null,
		lastFailureAt: new Date(T0 + 51 * MINUTE_MS).toISOString(),
	};
	stubHeartbeat(heartbeat);
	const counter = { calls: 0 };
	stubCountingListBackups(counter);

	await backupAlertService.checkStale(new Date(T0 + 52 * MINUTE_MS), INTERVAL_SCHEDULE);
	await flushDetachedWrites();
	expect(await selectNotifications(client())).toHaveLength(0);

	rmSync(join(backupsDir, newest));
	rmSync(backupManifestPath(join(backupsDir, newest)));
	heartbeat.lastRunAt = new Date(T0 + 53 * MINUTE_MS).toISOString();
	heartbeat.lastFailureAt = new Date(T0 + 53 * MINUTE_MS).toISOString();

	await backupAlertService.checkStale(new Date(T0 + 54 * MINUTE_MS), INTERVAL_SCHEDULE);
	await flushDetachedWrites();

	const rows = await selectNotifications(client());
	expect(rows).toHaveLength(2);
	for (const row of rows) {
		expect(row.data).toMatchObject({
			code: "backup.stale",
			lastSuccessAt: new Date(T0 + 40 * MINUTE_MS).toISOString(),
			ageMs: 14 * MINUTE_MS,
			thresholdMs: 2 * MINUTE_MS,
		});
	}
	expect(counter.calls).toBe(2);
});
