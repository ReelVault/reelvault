import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { writeBackupManifest } from "@/services/admin/backup-manifest.utils";
import { databaseBackupService } from "@/services/admin/database-backup.service";
import { clearMaintenanceProgress, getMaintenanceStatus } from "@/services/admin/maintenance-progress.publisher";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { isRecord } from "@/utils/types/type.utils";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { selectAdminAuditLogs } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { consumeRestoreMarker, DatabaseRestoreService, RESTORE_MARKER_FILE_NAME } from "./database-restore.service";

// The swap helper and the restart leave the test process; only the marker and progress are under test.
mockModuleWithRealExports("@/services/updates/install/restart.scheduler", { detachedSpawn: () => undefined });
mockModuleWithRealExports("@/system/shutdown.service", { requestApplicationRestart: () => undefined });
afterAll(() => restoreModuleMocks());

const db = useTestDatabase();
const stubs: Array<{ restore(): void }> = [];
const BACKUP_NAME = "nightly.sqlite";
let backupsDir: string;
let originalBackupsDir: string;
let restoreRoot: string;

beforeAll(() => databaseFactory.migrate());

beforeEach(async () => {
	backupsDir = await mkdtemp(join(tmpdir(), "rv-restore-marker-backups-"));
	originalBackupsDir = serverConfig.paths.backups;
	systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
	restoreRoot = await mkdtemp(join(tmpdir(), "rv-restore-marker-"));
	await db.client().insert(schema.users).values({
		id: "admin-9",
		name: "admin-9",
		email: "admin-9@example.com",
		emailVerified: true,
		role: "admin",
	});
	clearMaintenanceProgress();
});

afterEach(async () => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.setRuntimeValue("paths.backups", originalBackupsDir);
	await removeTree(backupsDir);
	await removeTree(restoreRoot);
	clearMaintenanceProgress();
});

/** A real SQLite backup with a real manifest; only the process-level restart side effects are stubbed. */
async function createBackupFile(): Promise<string> {
	const filePath = join(backupsDir, BACKUP_NAME);
	const source = new Database(filePath);
	source.run("CREATE TABLE __drizzle_migrations (id INTEGER, name TEXT)");
	source.close();
	await writeBackupManifest(filePath, { migrationTags: [] });

	return BACKUP_NAME;
}

test("a restore writes the swap marker and announces every stage up to the restart", async () => {
	const fileName = await createBackupFile();
	stubs.push(
		stubMethod(databaseBackupService, "createBackup", async () => ({
			fileName: "pre-restore.sqlite",
			filePath: join(backupsDir, "pre-restore.sqlite"),
			sizeBytes: 1024,
			createdAt: "2026-10-09T10:00:00.000Z",
			manifestStatus: "valid" as const,
		})),
	);
	const stages: string[] = [];
	stubs.push(
		stubMethod(realtimeService, "broadcastToAdmins", (...args: never[]) => {
			const frame: unknown = args[1];
			if (isRecord(frame) && typeof frame.stage === "string") stages.push(frame.stage);
		}),
	);
	const operationId = "11111111-1111-4111-8111-111111111111";
	const service = new DatabaseRestoreService();

	const result = await service.restore(fileName, restoreRoot, "reelvault.sqlite", process.cwd(), {
		pathRemap: [{ from: "/old", to: "/new" }],
		operationId,
		actorUserId: "admin-7",
	});

	expect(result.restoredFrom).toBe(fileName);
	expect(stages).toEqual([
		"restore.validated",
		"restore.staging",
		"restore.remapping",
		"restore.safety_backup",
		"restore.swap_scheduled",
		"restore.restarting",
	]);
	expect(getMaintenanceStatus(operationId)).toMatchObject({ stage: "restore.restarting", operationId });
	const marker: unknown = JSON.parse(await Bun.file(join(restoreRoot, RESTORE_MARKER_FILE_NAME)).text());
	expect(marker).toEqual({
		fileName,
		actorUserId: "admin-7",
		operationId,
		outcome: "pending",
		path: join(restoreRoot, "reelvault.sqlite"),
	});
});

test("boot reports a completed swap from the marker, audits it and removes the marker", async () => {
	const markerPath = join(restoreRoot, RESTORE_MARKER_FILE_NAME);
	const operationId = "22222222-2222-4222-8222-222222222222";
	await Bun.write(
		markerPath,
		`${JSON.stringify({ fileName: "nightly.sqlite", actorUserId: "admin-9", operationId, outcome: "completed", path: "/data/reelvault.sqlite" })}\n`,
	);

	await consumeRestoreMarker(restoreRoot);

	expect(getMaintenanceStatus(operationId)).toMatchObject({
		stage: "restore.completed",
		action: "database-restore",
		completed: true,
		failed: false,
	});
	await waitFor(async () => (await selectAdminAuditLogs(db.client())).some((row) => row.resourceId === "nightly.sqlite"));
	expect((await selectAdminAuditLogs(db.client())).find((row) => row.resourceId === "nightly.sqlite")).toMatchObject({
		action: "update",
		resourceType: "database_restore",
		actorUserId: "admin-9",
		afterJson: JSON.stringify({ outcome: "completed", operationId }),
	});
	expect(await Bun.file(markerPath).exists()).toBe(false);
});

test("boot reports a failed swap from the marker and clears it", async () => {
	const markerPath = join(restoreRoot, RESTORE_MARKER_FILE_NAME);
	const operationId = "33333333-3333-4333-8333-333333333333";
	await Bun.write(
		markerPath,
		`${JSON.stringify({ fileName: "nightly.sqlite", actorUserId: "admin-9", operationId, outcome: "failed", path: "/data/reelvault.sqlite" })}\n`,
	);

	await consumeRestoreMarker(restoreRoot);

	expect(getMaintenanceStatus(operationId)).toMatchObject({
		stage: "restore.failed",
		action: "database-restore",
		completed: false,
		failed: true,
	});
	await waitFor(async () => (await selectAdminAuditLogs(db.client())).some((row) => row.resourceId === "nightly.sqlite"));
	expect((await selectAdminAuditLogs(db.client())).find((row) => row.resourceId === "nightly.sqlite")).toMatchObject({
		afterJson: JSON.stringify({ outcome: "failed", operationId }),
	});
	expect(await Bun.file(markerPath).exists()).toBe(false);
});
