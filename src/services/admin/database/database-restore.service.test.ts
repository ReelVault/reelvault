import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useRestoreEnvironment } from "../../../../tests/helpers/restore-environment.helper";
import { backupManifestPath } from "./backup-manifest.utils";
import { databaseBackupService } from "./database-backup.service";
import { DatabaseRestoreService } from "./database-restore.service";

useRestoreEnvironment();

const stubs: Array<{ restore(): void }> = [];
const createdBackups: string[] = [];
let restoreRoot = "";

afterEach(async () => {
	for (const stub of stubs.splice(0)) stub.restore();
	for (const fileName of createdBackups.splice(0)) await databaseBackupService.deleteBackup(fileName);
	if (restoreRoot) {
		await removeTree(restoreRoot);
		restoreRoot = "";
	}
});

const LOCATED_BACKUP = {
	fileName: "nightly.sqlite",
	path: "/backups/nightly.sqlite",
	sizeBytes: 1024,
	createdAt: "2026-10-09T10:00:00.000Z",
	manifestStatus: "valid" as const,
	inspection: { status: "valid" as const },
};

/** Creates a real backup with a real manifest and stubs only the process-level restart side effects. */
async function validBackup(): Promise<string> {
	const backup = await databaseBackupService.createBackup();
	createdBackups.push(backup.fileName);
	stubs.push(
		stubMethod(databaseBackupService, "createBackup", () =>
			Promise.resolve({
				fileName: "pre-restore.sqlite",
				filePath: "/backups/pre-restore.sqlite",
				sizeBytes: 1024,
				createdAt: "2026-10-09T10:00:00.000Z",
				manifestStatus: "valid" as const,
			}),
		),
	);

	return backup.fileName;
}

async function restore(fileName: string): Promise<unknown> {
	restoreRoot = await mkdtemp(join(tmpdir(), "rv-restore-test-"));

	return await new DatabaseRestoreService().restore(fileName, restoreRoot, "reelvault.sqlite", process.cwd());
}

describe("DatabaseRestoreService.restore", () => {
	test("refuses to restore while streams are active, naming how many", async () => {
		stubs.push(stubMethod(databaseBackupService, "findBackupFile", () => Promise.resolve(LOCATED_BACKUP)));
		const service = new DatabaseRestoreService(() => 2);

		await expect(service.restore("nightly.sqlite", "/root", "reelvault.sqlite", "/cwd")).rejects.toMatchObject({
			code: "database.restore_blocked_active_streams",
			params: { activeStreams: 2 },
		});
	});

	test("refuses a backup whose checksum no longer matches its manifest", async () => {
		const fileName = await validBackup();
		const path = (await databaseBackupService.listBackups()).find((backup) => backup.fileName === fileName)?.filePath ?? "";
		const bytes = Buffer.from(await readFile(path));
		bytes[24] = (bytes[24] ?? 0) ^ 0x01;
		await writeFile(path, bytes);

		await expect(restore(fileName)).rejects.toMatchObject({
			code: "database.restore_invalid_manifest",
			params: { reason: "checksum_mismatch" },
		});
	});

	test("refuses a backup whose size no longer matches its manifest", async () => {
		const fileName = await validBackup();
		const path = (await databaseBackupService.listBackups()).find((backup) => backup.fileName === fileName)?.filePath ?? "";
		const bytes = await readFile(path);
		await writeFile(path, Buffer.concat([bytes, Buffer.from("x")]));

		await expect(restore(fileName)).rejects.toMatchObject({
			code: "database.restore_invalid_manifest",
			params: { reason: "size_mismatch" },
		});
	});

	test("restores a legacy backup after its SQLite quick check passes", async () => {
		const fileName = await validBackup();
		const path = (await databaseBackupService.listBackups()).find((backup) => backup.fileName === fileName)?.filePath ?? "";
		await unlink(backupManifestPath(path));

		expect(await restore(fileName)).toMatchObject({ success: true, manifestStatus: "legacy", restoredFrom: fileName });
	});

	test("restores a backup whose manifest verifies", async () => {
		const fileName = await validBackup();

		expect(await restore(fileName)).toMatchObject({ success: true, manifestStatus: "valid", restoredFrom: fileName });
	});

	test("an abort while staging leaves the live database untouched and removes the staged copy", async () => {
		const fileName = await validBackup();
		restoreRoot = await mkdtemp(join(tmpdir(), "rv-restore-abort-"));
		const dbPath = join(restoreRoot, "reelvault.sqlite");
		await writeFile(dbPath, "live-database-bytes");
		const before = await readFile(dbPath);
		const controller = new AbortController();
		stubs.push(
			stubMethod(databaseMaintenanceRepository, "applyPathRemaps", () => {
				controller.abort();

				return { libraryPaths: 0, mediaFiles: 0 };
			}),
		);
		const service = new DatabaseRestoreService();

		await expect(
			service.restore(fileName, restoreRoot, "reelvault.sqlite", process.cwd(), {
				pathRemap: [{ from: "/old", to: "/new" }],
				signal: controller.signal,
			}),
		).rejects.toMatchObject({ name: "CancellationError" });

		expect(await readFile(dbPath)).toEqual(before);
		expect(existsSync(`${dbPath}.restore`)).toBe(false);
	});
});
