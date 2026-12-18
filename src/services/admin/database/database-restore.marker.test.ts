import { Database } from "bun:sqlite";
import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import { createRestartCoordinator, type RestartCoordinator } from "@/system/restart-coordinator";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { isRecord } from "@/utils/types/type.utils";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { selectAdminAuditLogs } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { writeBackupManifest } from "./backup-manifest.utils";
import { databaseBackupService } from "./database-backup.service";
import {
	consumeRestoreMarker,
	DatabaseRestoreService,
	RESTORE_MARKER_FILE_NAME,
	sweepAbandonedRestoreFiles,
} from "./database-restore.service";
import { clearMaintenanceProgress, getMaintenanceStatus } from "./maintenance-progress.publisher";

// The swap helper is captured instead of spawned, so swap tests can run it against temp files.
interface SpawnedHelper {
	command: string;
	args: string[];
}
const spawnedHelpers: SpawnedHelper[] = [];

/** A real coordinator whose helper spawn and restart request stay in the test process. */
function capturingCoordinator(): RestartCoordinator {
	return createRestartCoordinator({
		spawnDetached: (command, args) => {
			spawnedHelpers.push({ command, args: [...args] });
		},
		requestRestart: () => true,
	});
}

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
	spawnedHelpers.length = 0;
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

interface ScheduledSwap {
	dbPath: string;
	stagedPath: string;
	markerPath: string;
}

/** Schedules a restore whose detached helper the swap tests then run by hand against temp files. */
async function scheduleSwap(
	fileName: string,
	operationId: string,
	coordinator: RestartCoordinator = capturingCoordinator(),
): Promise<ScheduledSwap> {
	stubs.push(
		stubMethod(databaseBackupService, "createBackup", async () => ({
			fileName: "pre-restore.sqlite",
			filePath: join(backupsDir, "pre-restore.sqlite"),
			sizeBytes: 1024,
			createdAt: "2026-10-09T10:00:00.000Z",
			manifestStatus: "valid" as const,
		})),
	);
	const startScript = join(restoreRoot, "start.sh");
	await Bun.write(startScript, "#!/bin/sh\nexit 0\n");
	chmodSync(startScript, 0o755);
	await new DatabaseRestoreService(undefined, undefined, undefined, coordinator).restore(
		fileName,
		restoreRoot,
		"reelvault.sqlite",
		restoreRoot,
		{
			operationId,
			actorUserId: "admin-7",
		},
	);

	return {
		dbPath: join(restoreRoot, "reelvault.sqlite"),
		stagedPath: join(restoreRoot, "reelvault.sqlite.restore"),
		markerPath: join(restoreRoot, RESTORE_MARKER_FILE_NAME),
	};
}

async function deadProcessId(): Promise<number> {
	const child = Bun.spawn(["sh", "-c", "exit 0"], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
	await child.exited;

	return child.pid;
}

/** Runs the captured helper with a dead pid in place of the test process, so its wait loop exits at once. */
async function runCapturedSwap(pathOverride?: string): Promise<void> {
	const call = spawnedHelpers.at(-1);
	if (!call) throw new Error("Expected the restore to schedule a swap helper");
	const script = call.args.at(1) ?? "";
	const child = Bun.spawn(["sh", "-c", script, "sh", String(await deadProcessId()), ...call.args.slice(4)], {
		stdout: "ignore",
		stderr: "pipe",
		stdin: "ignore",
		...(pathOverride ? { env: { PATH: pathOverride } } : {}),
	});
	const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	if (exitCode !== 0) throw new Error(`Swap helper exited ${exitCode}: ${stderr.trim()}`);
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
	const service = new DatabaseRestoreService(undefined, undefined, undefined, capturingCoordinator());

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
	// The marker names the account, operation and database path: owner-only beside the staged copy.
	expect(statSync(join(restoreRoot, RESTORE_MARKER_FILE_NAME)).mode & 0o777).toBe(0o600);
	const marker: unknown = JSON.parse(await Bun.file(join(restoreRoot, RESTORE_MARKER_FILE_NAME)).text());
	expect(marker).toEqual({
		fileName,
		actorUserId: "admin-7",
		operationId,
		outcome: "pending",
		path: join(restoreRoot, "reelvault.sqlite"),
		preRestoreBackup: "pre-restore.sqlite",
		restoredSha256: expectedRestoredContentSha256(await readFile(join(backupsDir, fileName))),
	});
});

function expectedBackupSha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** Content hash with SQLite's WAL-rewritten header fields zeroed, matching the staged restore marker. */
function expectedRestoredContentSha256(bytes: Uint8Array): string {
	const copy = Buffer.from(bytes);
	if (copy.length >= 100 && copy.subarray(0, 16).toString("latin1") === "SQLite format 3\0") {
		copy[18] = 0;
		copy[19] = 0;
		copy.fill(0, 24, 28);
		copy.fill(0, 92, 96);
	}

	return createHash("sha256").update(copy).digest("hex");
}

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

test("boot resolves a pending marker after the real database factory rewrites the restored file to WAL", async () => {
	const markerPath = join(restoreRoot, RESTORE_MARKER_FILE_NAME);
	const dbPath = join(restoreRoot, "reelvault.sqlite");
	const operationId = "12121212-1212-4121-8121-121212121212";
	const source = new Database(dbPath);
	source.run("CREATE TABLE sentinel (id INTEGER PRIMARY KEY)");
	source.run("INSERT INTO sentinel (id) VALUES (1)");
	source.close();
	const restoredBytes = await readFile(dbPath);
	await Bun.write(
		markerPath,
		`${JSON.stringify({
			fileName: "nightly.sqlite",
			actorUserId: "admin-9",
			operationId,
			outcome: "pending",
			path: dbPath,
			preRestoreBackup: "reelvault_backup_pre.sqlite",
			restoredSha256: expectedRestoredContentSha256(restoredBytes),
		})}\n`,
	);
	// The real boot imports the global database factory, whose constructor switches
	// the restored rollback-journal snapshot to WAL before the marker is read.
	const bootFactory = new DatabaseFactory(dbPath);
	try {
		const walBytes = await readFile(dbPath);
		expect(walBytes.equals(restoredBytes)).toBe(false);

		await consumeRestoreMarker(restoreRoot);

		expect(getMaintenanceStatus(operationId)).toMatchObject({
			stage: "restore.completed",
			completed: true,
			failed: false,
		});
		await waitFor(async () => (await selectAdminAuditLogs(db.client())).some((row) => row.resourceId === "nightly.sqlite"));
		expect((await selectAdminAuditLogs(db.client())).find((row) => row.resourceId === "nightly.sqlite")).toMatchObject({
			afterJson: JSON.stringify({ outcome: "completed", operationId }),
		});
		expect(await Bun.file(markerPath).exists()).toBe(false);
	} finally {
		bootFactory.shutdown();
	}
});

test("boot resolves a pending marker whose live database does not match the restored hash as failed", async () => {
	const markerPath = join(restoreRoot, RESTORE_MARKER_FILE_NAME);
	const dbPath = join(restoreRoot, "reelvault.sqlite");
	const operationId = "23232323-2323-4232-8232-232323232323";
	await Bun.write(dbPath, "live-database-bytes");
	await Bun.write(
		markerPath,
		`${JSON.stringify({
			fileName: "nightly.sqlite",
			actorUserId: "admin-9",
			operationId,
			outcome: "pending",
			path: dbPath,
			preRestoreBackup: "reelvault_backup_pre.sqlite",
			restoredSha256: expectedBackupSha256(Buffer.from("restored-database-bytes")),
		})}\n`,
	);

	await consumeRestoreMarker(restoreRoot);

	expect(getMaintenanceStatus(operationId)).toMatchObject({
		stage: "restore.failed",
		completed: false,
		failed: true,
	});
	await waitFor(async () => (await selectAdminAuditLogs(db.client())).some((row) => row.resourceId === "nightly.sqlite"));
	expect((await selectAdminAuditLogs(db.client())).find((row) => row.resourceId === "nightly.sqlite")).toMatchObject({
		afterJson: JSON.stringify({ outcome: "failed", operationId }),
	});
});

test("a same-directory rename swaps the staged database in place and removes WAL sidecars", async () => {
	const fileName = await createBackupFile();
	const operationId = "44444444-4444-4444-8444-444444444444";
	const swap = await scheduleSwap(fileName, operationId);
	await Bun.write(swap.dbPath, "live-database-bytes");
	await Bun.write(`${swap.dbPath}-wal`, "wal-bytes");
	await Bun.write(`${swap.dbPath}-shm`, "shm-bytes");
	const stagedBytes = await readFile(swap.stagedPath);
	const stagedInode = statSync(swap.stagedPath).ino;

	await runCapturedSwap();

	expect(await readFile(swap.dbPath)).toEqual(stagedBytes);
	expect(statSync(swap.dbPath).ino).toBe(stagedInode);
	// The swap replaces the live inode: the restored database keeps the staged copy's owner-only mode.
	expect(statSync(swap.dbPath).mode & 0o777).toBe(0o600);
	expect(existsSync(swap.stagedPath)).toBe(false);
	expect(existsSync(`${swap.dbPath}-wal`)).toBe(false);
	expect(existsSync(`${swap.dbPath}-shm`)).toBe(false);
	expect(JSON.parse(await readFile(swap.markerPath, "utf8"))).toEqual({
		fileName,
		actorUserId: "admin-7",
		operationId,
		outcome: "completed",
		path: swap.dbPath,
		preRestoreBackup: "pre-restore.sqlite",
		restoredSha256: expectedRestoredContentSha256(stagedBytes),
	});
});

test("a failed rename falls back to copying the staged database and removes WAL sidecars", async () => {
	const fileName = await createBackupFile();
	const operationId = "55555555-5555-4555-8555-555555555555";
	const swap = await scheduleSwap(fileName, operationId);
	await Bun.write(swap.dbPath, "live-database-bytes");
	await Bun.write(`${swap.dbPath}-wal`, "wal-bytes");
	await Bun.write(`${swap.dbPath}-shm`, "shm-bytes");
	const stagedBytes = await readFile(swap.stagedPath);
	const stubDir = join(restoreRoot, "stubbin");
	await mkdir(stubDir);
	const failingMv = join(stubDir, "mv");
	const realMv = Bun.which("mv");
	if (!realMv) throw new Error("mv must be available on PATH");
	// Only the direct rename of the staged database fails; the atomic temp-file rename in the fallback succeeds.
	await Bun.write(failingMv, `#!/bin/sh\nif [ "$1" != "\${1%.restore}" ]; then exit 1; fi\nexec "${realMv}" "$@"\n`);
	chmodSync(failingMv, 0o755);

	await runCapturedSwap(`${stubDir}:/usr/bin:/bin`);

	expect(await readFile(swap.dbPath)).toEqual(stagedBytes);
	expect(statSync(swap.dbPath).mode & 0o777).toBe(0o600);
	expect(existsSync(swap.stagedPath)).toBe(false);
	expect(existsSync(`${swap.dbPath}.restore-copy`)).toBe(false);
	expect(existsSync(`${swap.dbPath}-wal`)).toBe(false);
	expect(existsSync(`${swap.dbPath}-shm`)).toBe(false);
	expect(JSON.parse(await readFile(swap.markerPath, "utf8"))).toEqual({
		fileName,
		actorUserId: "admin-7",
		operationId,
		outcome: "completed",
		path: swap.dbPath,
		preRestoreBackup: "pre-restore.sqlite",
		restoredSha256: expectedRestoredContentSha256(stagedBytes),
	});
});

test("boot continues past a restore marker whose bytes never arrive", async () => {
	const markerPath = join(restoreRoot, RESTORE_MARKER_FILE_NAME);
	// A FIFO with no writer: reading the marker never returns a byte.
	await Bun.spawn(["mkfifo", markerPath]).exited;

	await expect(consumeRestoreMarker(restoreRoot, 20)).resolves.toBeUndefined();
	expect(existsSync(markerPath)).toBe(true);
});

test("a missing staged file writes the failed marker and leaves the live database untouched", async () => {
	const fileName = await createBackupFile();
	const operationId = "66666666-6666-4666-8666-666666666666";
	const swap = await scheduleSwap(fileName, operationId);
	await Bun.write(swap.dbPath, "live-database-bytes");
	await Bun.write(`${swap.dbPath}-wal`, "wal-bytes");
	await Bun.file(swap.stagedPath).delete();

	await runCapturedSwap();

	expect(JSON.parse(await readFile(swap.markerPath, "utf8"))).toEqual({
		fileName,
		actorUserId: "admin-7",
		operationId,
		outcome: "failed",
		path: swap.dbPath,
		preRestoreBackup: "pre-restore.sqlite",
		restoredSha256: expectedRestoredContentSha256(await readFile(join(backupsDir, fileName))),
	});
	expect((await readFile(swap.dbPath)).toString()).toBe("live-database-bytes");
	expect((await readFile(`${swap.dbPath}-wal`)).toString()).toBe("wal-bytes");
	expect(existsSync(swap.stagedPath)).toBe(false);
});

test("a read-only live database writes the failed marker and keeps the staged copy", async () => {
	const fileName = await createBackupFile();
	const operationId = "77777777-7777-4777-8777-777777777777";
	const swap = await scheduleSwap(fileName, operationId);
	await Bun.write(swap.dbPath, "live-database-bytes");
	await Bun.write(`${swap.dbPath}-wal`, "wal-bytes");
	const stagedBytes = await readFile(swap.stagedPath);
	chmodSync(swap.dbPath, 0o444);

	await runCapturedSwap();

	expect(JSON.parse(await readFile(swap.markerPath, "utf8"))).toEqual({
		fileName,
		actorUserId: "admin-7",
		operationId,
		outcome: "failed",
		path: swap.dbPath,
		preRestoreBackup: "pre-restore.sqlite",
		restoredSha256: expectedRestoredContentSha256(await readFile(join(backupsDir, fileName))),
	});
	expect((await readFile(swap.dbPath)).toString()).toBe("live-database-bytes");
	expect(await readFile(swap.stagedPath)).toEqual(stagedBytes);
	expect((await readFile(`${swap.dbPath}-wal`)).toString()).toBe("wal-bytes");
});

test("a restored backup starts a readable database containing the backed-up sentinel row", async () => {
	const sentinelId = "restore-sentinel-user";
	await db.client().insert(schema.users).values({
		id: sentinelId,
		name: "Restore sentinel",
		email: "restore-sentinel@example.com",
		emailVerified: true,
		role: "admin",
	});
	const backupName = "boot-sentinel.sqlite";
	const backupPath = join(backupsDir, backupName);
	db.sqlite().run(`VACUUM INTO '${backupPath}'`);
	const { tags, applied } = databaseMaintenanceRepository.getMigrationStatus();
	await writeBackupManifest(backupPath, { migrationTags: tags.slice(0, applied) });
	const operationId = "34343434-3434-4434-8434-343434343434";
	const startScript = join(restoreRoot, "start.sh");
	await Bun.write(startScript, "#!/bin/sh\nexit 0\n");
	chmodSync(startScript, 0o755);
	await new DatabaseRestoreService(undefined, undefined, undefined, capturingCoordinator()).restore(
		backupName,
		restoreRoot,
		"reelvault.sqlite",
		restoreRoot,
		{ operationId, actorUserId: "admin-7" },
	);

	await runCapturedSwap();

	const restoredPath = join(restoreRoot, "reelvault.sqlite");
	const restored = new DatabaseFactory(restoredPath);
	try {
		// The swap left no sidecars; reopening creates WAL/SHM that inherit the restored file's owner-only mode.
		for (const suffix of ["", "-wal", "-shm"]) {
			expect(statSync(`${restoredPath}${suffix}`).mode & 0o777).toBe(0o600);
		}
		restored.migrate();
		const row = restored.sqlite.query<{ id: string }, [string]>("SELECT id FROM users WHERE id = ?").get(sentinelId);
		expect(row).toEqual({ id: sentinelId });
	} finally {
		restored.shutdown();
	}
	expect(JSON.parse(await readFile(join(restoreRoot, RESTORE_MARKER_FILE_NAME), "utf8"))).toMatchObject({
		fileName: backupName,
		operationId,
		outcome: "completed",
	});
});

test("a restore on Windows registers the database swap with a batch helper instead of a shell helper", async () => {
	const fileName = await createBackupFile();
	const operationId = "88888888-8888-4888-8888-888888888888";
	const windowsCoordinator = createRestartCoordinator({
		platform: "win32",
		spawnDetached: (command, args) => {
			spawnedHelpers.push({ command, args: [...args] });
		},
		requestRestart: () => true,
	});

	const swap = await scheduleSwap(fileName, operationId, windowsCoordinator);
	const scriptPath = join(restoreRoot, "database-restore.cmd");
	const script = await readFile(scriptPath, "utf8");

	expect(statSync(scriptPath).mode & 0o777).toBe(0o600);
	expect(statSync(`${swap.markerPath}.completed`).mode & 0o777).toBe(0o600);
	expect(spawnedHelpers.at(-1)?.command).toBe("cmd");
	expect(spawnedHelpers.at(-1)?.args).toEqual(["/c", "start", "", scriptPath]);
	expect(script).toContain('move /y "%STAGED_0%" "%TARGET_0%" >NUL 2>&1');
	expect(script).toContain('copy /y "%COMPLETED_FILE%" "%MARKER%" >NUL');
	expect(script).toContain(String.raw`start "" "%LAUNCH_DIR%\start.bat"`);
	expect(script).not.toContain("start.sh");
	expect(script).not.toContain("systemctl");
	expect(JSON.parse(await readFile(`${swap.markerPath}.completed`, "utf8"))).toEqual({
		fileName,
		actorUserId: "admin-7",
		operationId,
		outcome: "completed",
		path: swap.dbPath,
		preRestoreBackup: "pre-restore.sqlite",
		restoredSha256: expectedRestoredContentSha256(await readFile(join(backupsDir, fileName))),
	});
	expect(JSON.parse(await readFile(swap.markerPath, "utf8"))).toEqual({
		fileName,
		actorUserId: "admin-7",
		operationId,
		outcome: "pending",
		path: swap.dbPath,
		preRestoreBackup: "pre-restore.sqlite",
		restoredSha256: expectedRestoredContentSha256(await readFile(join(backupsDir, fileName))),
	});
	expect(existsSync(swap.stagedPath)).toBe(true);
	expect(existsSync(swap.dbPath)).toBe(false);
});

test("sweep removes a leftover restore staging copy and journal but keeps the live database", async () => {
	const dbPath = join(restoreRoot, "reelvault.sqlite");
	const stagedPath = `${dbPath}.restore`;
	const journalPath = `${stagedPath}-journal`;
	await Bun.write(dbPath, "live-database-bytes");
	await Bun.write(stagedPath, "stale-staged-copy");
	await Bun.write(journalPath, "stale-journal");

	await sweepAbandonedRestoreFiles(restoreRoot, "reelvault.sqlite");

	expect(existsSync(stagedPath)).toBe(false);
	expect(existsSync(journalPath)).toBe(false);
	expect(await readFile(dbPath, "utf8")).toBe("live-database-bytes");
});
