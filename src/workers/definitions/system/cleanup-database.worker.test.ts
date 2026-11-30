import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Logger } from "@reelvault/sdk/common";
import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import {
	insertNotifications,
	insertProfiles,
	insertUsers,
	selectNotifications,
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
