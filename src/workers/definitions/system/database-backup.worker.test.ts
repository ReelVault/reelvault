import { Database } from "bun:sqlite";
import { beforeAll, expect, test } from "bun:test";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { databaseBackupService } from "@/services/admin/database/database-backup.service";
import { isRecord } from "@/utils/types/type.utils";

import { noopLogger } from "../../../../tests/helpers/logger.helper";
import { databaseBackupWorker } from "./database-backup.worker";

beforeAll(() => databaseFactory.migrate());

test("the backup worker schedules a daily run and writes a verified backup with its manifest", async () => {
	expect(databaseBackupWorker.defaultTriggers).toEqual([{ id: "database-backup-daily", type: "daily", timeOfDay: "01:30" }]);

	const result = await databaseBackupWorker.handler({
		taskId: "task-1",
		workerId: "database-backup",
		operationId: "operation-1",
		data: undefined,
		attempt: 1,
		signal: new AbortController().signal,
		updateProgress: () => Promise.resolve(),
		extendTimeout: () => undefined,
		logger: noopLogger(),
	});
	if (!isRecord(result) || typeof result.backupFileName !== "string") throw new Error("The worker did not report a backup file");

	const backupPath = join(serverConfig.paths.backups, result.backupFileName);
	try {
		const snapshot = new Database(backupPath, { readonly: true });
		try {
			expect(snapshot.query("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
		} finally {
			snapshot.close();
		}
		expect(result.sizeBytes).toBe(Bun.file(backupPath).size);
		expect(await Bun.file(`${backupPath}.manifest.json`).exists()).toBe(true);
	} finally {
		await databaseBackupService.deleteBackup(result.backupFileName);
	}
});
