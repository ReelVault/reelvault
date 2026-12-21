import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { RESTORE_MARKER_FILE_NAME } from "@/integrations/drizzle-orm/restore-marker.recovery";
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
	test("refuses to restore while streams are active, naming how many, without consuming confirmation", async () => {
		stubs.push(stubMethod(databaseBackupService, "findBackupFile", () => Promise.resolve(LOCATED_BACKUP)));
		const service = new DatabaseRestoreService(() => 2);
		let confirmationConsumed = false;

		await expect(
			service.restore("nightly.sqlite", "/root", "reelvault.sqlite", "/cwd", {
				onValidated: () => {
					confirmationConsumed = true;
				},
			}),
		).rejects.toMatchObject({
			code: "database.restore_blocked_active_streams",
			params: { activeStreams: 2 },
		});
		expect(confirmationConsumed).toBe(false);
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

	test("stages a private copy of the backup and records its hash in the swap marker", async () => {
		const fileName = await validBackup();
		restoreRoot = await mkdtemp(join(tmpdir(), "rv-restore-stage-"));
		const backupPath = join(serverConfig.paths.backups, fileName);
		const backupBytes = await readFile(backupPath);

		await new DatabaseRestoreService().restore(fileName, restoreRoot, "reelvault.sqlite", process.cwd(), {
			operationId: "99999999-9999-4999-8999-999999999999",
		});

		const stagedPath = join(restoreRoot, "reelvault.sqlite.restore");
		expect(((await stat(stagedPath)).mode & 0o777).toString(8)).toBe("600");
		const marker = JSON.parse(await readFile(join(restoreRoot, RESTORE_MARKER_FILE_NAME), "utf8")) as { restoredSha256: string };
		const normalized = Buffer.from(backupBytes);
		normalized[18] = 0;
		normalized[19] = 0;
		normalized.fill(0, 24, 28);
		normalized.fill(0, 92, 96);
		expect(marker.restoredSha256).toBe(createHash("sha256").update(normalized).digest("hex"));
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

describe("DatabaseRestoreService legacy schema validation", () => {
	for (const [kind, statements] of [
		["view", ["CREATE VIEW injected_view AS SELECT 1"]],
		["trigger", ["CREATE TRIGGER injected_trigger AFTER INSERT ON users BEGIN SELECT 1; END"]],
		[
			"spoofed FTS trigger",
			["DROP TRIGGER metadata_fts_insert", "CREATE TRIGGER metadata_fts_insert AFTER INSERT ON metadata BEGIN DELETE FROM users; END"],
		],
	] as const) {
		test(`refuses a legacy backup carrying an unexpected ${kind} before the swap`, async () => {
			const fileName = await validBackup();
			const path = (await databaseBackupService.listBackups()).find((backup) => backup.fileName === fileName)?.filePath ?? "";
			await unlink(backupManifestPath(path));
			const db = new Database(path);
			try {
				for (const statement of statements) db.run(statement);
			} finally {
				db.close();
			}

			await expect(restore(fileName)).rejects.toMatchObject({
				category: "validation",
				code: "database.backup_invalid",
				params: { fileName },
			});
		});
	}
});

describe("DatabaseRestoreService concurrent restore guard", () => {
	test("refuses a second restore while one is already in progress", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		stubs.push(
			stubMethod(databaseBackupService, "findBackupFile", async () => {
				await gate;
				throw new Error("stopped after entering validation");
			}),
		);
		const service = new DatabaseRestoreService(() => 0);

		const first = service.restore("nightly.sqlite", "/root", "reelvault.sqlite", "/cwd");
		await expect(service.restore("nightly.sqlite", "/root", "reelvault.sqlite", "/cwd")).rejects.toMatchObject({
			category: "conflict",
			code: "conflict",
		});
		release();
		await expect(first).rejects.toBeInstanceOf(Error);
	});
});
