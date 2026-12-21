import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import type { Logger } from "@reelvault/sdk/common";

import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { pushDeviceSeed } from "../../../../tests/helpers/push-devices.fixture";
import {
	insertAdminAuditLogs,
	insertNotifications,
	insertProfiles,
	insertPushDevices,
	insertSessions,
	insertUsers,
	selectAdminAuditLogs,
	selectNotifications,
	selectPushDevices,
	selectUpdateHistory,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { cleanupDatabaseWorker } from "./cleanup-database.worker";

const db = useTestDatabase();
const stubs: MethodStub[] = [];

function noopLogger(): Logger {
	const noop = () => undefined;

	return {
		trace: noop,
		debug: noop,
		info: noop,
		warn: noop,
		error: noop,
		fatal: noop,
		child: () => noopLogger(),
		time: () => () => undefined,
	};
}

async function runCleanup() {
	return await cleanupDatabaseWorker.handler({
		taskId: "task-1",
		workerId: "clean-up-database",
		operationId: "operation-1",
		data: undefined,
		attempt: 1,
		signal: new AbortController().signal,
		updateProgress: () => Promise.resolve(),
		extendTimeout: () => undefined,
		logger: noopLogger(),
	});
}

beforeEach(async () => {
	// Maintenance statements run on the factory's own connection, outside the
	// per-test database; the behavior under test is the pruning counts.
	stubs.push(stubMethod(databaseFactory, "analyzeChunked", () => Promise.resolve()));
	stubs.push(stubMethod(databaseFactory, "optimizeFts", () => Promise.resolve(false)));
	await insertUsers(db.client(), { id: "user-1", name: "Alice", email: "alice@example.test", emailVerified: true });
	await insertProfiles(db.client(), { id: "profile-1", userId: "user-1", name: "Main" });
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.clearRuntimeValues();
	setSystemTime();
});

async function seedRows(): Promise<void> {
	await insertNotifications(db.client(), [
		{
			id: "old-notification",
			userId: "user-1",
			type: "system",
			title: "Old",
			data: {},
			createdAt: new Date("2020-01-01T00:00:00.000Z"),
		},
		{
			id: "recent-notification",
			userId: "user-1",
			type: "system",
			title: "Recent",
			data: {},
			createdAt: new Date(),
		},
	]);
	await db
		.client()
		.insert(schema.updateHistory)
		.values([
			{
				id: "old-run",
				action: "install",
				target: "server",
				status: "succeeded",
				fromVersion: "1.0.0",
				toVersion: "1.1.0",
				startedAt: new Date("2020-01-01T00:00:00.000Z"),
			},
			{
				id: "recent-run",
				action: "install",
				target: "server",
				status: "succeeded",
				fromVersion: "1.9.0",
				toVersion: "2.0.0",
				startedAt: new Date(),
			},
		]);
}

/** A registration three days before the pinned clock, well inside the 90-day window. */
const RECENT_REGISTRATION = new Date("2026-12-03T00:00:00.000Z");

describe("push device cleanup", () => {
	test("removes a phone not registered for 90 days and keeps one registered 89 days ago", async () => {
		setSystemTime(new Date("2026-12-04T03:00:00.000Z"));
		await insertSessions(db.client(), {
			id: "session-1",
			userId: "user-1",
			token: "token-1",
			expiresAt: new Date("2026-12-10T00:00:00.000Z"),
		});
		await insertPushDevices(db.client(), [
			{ ...pushDeviceSeed("device-stale", "user-1", "ExponentPushToken[device-stale]"), lastSeenAt: new Date("2026-09-04T03:00:00.000Z") },
			{
				...pushDeviceSeed("device-recent", "user-1", "ExponentPushToken[device-recent]"),
				lastSeenAt: new Date("2026-09-06T03:00:00.000Z"),
			},
		]);

		expect(await runCleanup()).toMatchObject({ prunedPushDevicesCount: 1 });

		expect((await selectPushDevices(db.client())).map((row) => row.id)).toEqual(["device-recent"]);
	});

	test("removes the phones of an account whose sessions have all ended and keeps those of an account with a live session", async () => {
		setSystemTime(new Date("2026-12-04T03:00:00.000Z"));
		await insertUsers(db.client(), { id: "user-2", name: "Ben", email: "ben@example.com", emailVerified: true });
		await insertSessions(db.client(), [
			{ id: "session-1", userId: "user-1", token: "token-1", expiresAt: new Date("2026-12-10T00:00:00.000Z") },
			{ id: "session-2", userId: "user-2", token: "token-2", expiresAt: new Date("2026-12-03T00:00:00.000Z") },
		]);
		await insertPushDevices(db.client(), [
			{ ...pushDeviceSeed("device-1", "user-1", "ExponentPushToken[device-1]"), lastSeenAt: RECENT_REGISTRATION },
			{ ...pushDeviceSeed("device-2", "user-2", "ExponentPushToken[device-2]"), lastSeenAt: RECENT_REGISTRATION },
		]);

		expect(await runCleanup()).toMatchObject({ prunedPushDevicesCount: 1 });

		expect((await selectPushDevices(db.client())).map((row) => row.id)).toEqual(["device-1"]);
	});
});

describe("database cleanup retention counts", () => {
	test("reports pruned counts when notification and update-history retention are positive", async () => {
		systemSettingsStore.setRuntimeValues({
			"system.database.notificationRetentionDays": 180,
			"system.database.updateHistoryRetentionDays": 180,
			"system.database.watchedHistoryRetentionDays": 0,
			"system.database.playbackEventsRetentionDays": 0,
			"system.database.auditRetentionDays": 0,
		});
		await seedRows();

		const result = await runCleanup();

		expect(result).toMatchObject({ prunedNotificationsCount: 1, prunedUpdateHistoryCount: 1 });
		expect((await selectNotifications(db.client())).map((row) => row.id)).toEqual(["recent-notification"]);
		expect((await selectUpdateHistory(db.client())).map((row) => row.toVersion)).toEqual(["2.0.0"]);
	});

	test("keeps every row when notification and update-history retention are zero", async () => {
		systemSettingsStore.setRuntimeValues({
			"system.database.notificationRetentionDays": 0,
			"system.database.updateHistoryRetentionDays": 0,
			"system.database.watchedHistoryRetentionDays": 0,
			"system.database.playbackEventsRetentionDays": 0,
			"system.database.auditRetentionDays": 0,
		});
		await seedRows();

		const result = await runCleanup();

		expect(result).toMatchObject({ prunedNotificationsCount: 0, prunedUpdateHistoryCount: 0 });
		expect((await selectNotifications(db.client())).map((row) => row.id).toSorted()).toEqual(["old-notification", "recent-notification"]);
		expect((await selectUpdateHistory(db.client())).map((row) => row.toVersion).toSorted()).toEqual(["1.1.0", "2.0.0"]);
	});
});

describe("auth challenge cleanup", () => {
	test("removes expired challenges and keeps live ones", async () => {
		setSystemTime(new Date("2026-12-04T03:00:00.000Z"));
		await db
			.client()
			.insert(schema.verifications)
			.values([
				{ id: "expired-challenge", identifier: "challenge-1", value: "user-1", expiresAt: new Date("2026-12-03T00:00:00.000Z") },
				{ id: "live-challenge", identifier: "challenge-2", value: "user-1", expiresAt: new Date("2026-12-05T00:00:00.000Z") },
			]);

		expect(await runCleanup()).toMatchObject({ prunedVerificationsCount: 1 });

		const remaining = await db.client().select().from(schema.verifications);
		expect(remaining.map((row) => row.id)).toEqual(["live-challenge"]);
	});
});

describe("database cleanup audit retention", () => {
	test("keeps audit rows younger than thirty days even when retention is set to one day", async () => {
		const now = new Date("2026-06-01T00:00:00.000Z");
		setSystemTime(now);
		systemSettingsStore.setRuntimeValues({ "system.database.auditRetentionDays": 1 });
		const row = (id: string, daysOld: number) => ({
			id,
			action: "update" as const,
			resourceType: "settings",
			createdAt: new Date(now.getTime() - daysOld * 86_400_000),
		});
		await insertAdminAuditLogs(db.client(), [row("audit-10-days", 10), row("audit-60-days", 60)]);

		await runCleanup();

		expect((await selectAdminAuditLogs(db.client())).map((entry) => entry.id)).toEqual(["audit-10-days"]);
	});

	test("prunes security event rows after thirty days while keeping general audit rows", async () => {
		const now = new Date("2026-06-01T00:00:00.000Z");
		setSystemTime(now);
		systemSettingsStore.setRuntimeValues({ "system.database.auditRetentionDays": 0 });
		const row = (id: string, resourceType: string, action: "create" | "update", daysOld: number) => ({
			id,
			action,
			resourceType,
			createdAt: new Date(now.getTime() - daysOld * 86_400_000),
		});
		await insertAdminAuditLogs(db.client(), [
			row("event-old", "auth.login", "create", 40),
			row("event-new", "auth.login", "create", 10),
			row("settings-old", "settings", "update", 40),
		]);

		const result = await runCleanup();

		expect(result).toMatchObject({ prunedSecurityEventsCount: 1 });
		expect((await selectAdminAuditLogs(db.client())).map((entry) => entry.id).toSorted()).toEqual(["event-new", "settings-old"]);
	});
});
