import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { systemSettingsStore } from "@/config/system-settings.store";
import { SERVER_VERSION } from "@/config/version.constants";
import { MIGRATIONS_DIR } from "@/integrations/drizzle-orm/constants/migrations.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import { updateHistoryRepository } from "@/repositories/updates/update-history.repository";
import { PromiseTimeoutError } from "@/utils/async/promise.utils";
import { statWithTimeout as actualStatWithTimeout } from "@/utils/filesystem/file.utils";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import {
	backupManifestPath,
	cachedBackupManifestInspection,
	readBackupManifestSummary,
	rememberBackupManifestInspection,
	writeBackupManifest,
} from "./backup-manifest.utils";
import { databaseBackupService } from "./database-backup.service";

const BACKUP_NAME_PATTERN = /^reelvault_backup_.+\.sqlite$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

/** Migration folder tags shipped with this server, read from the filesystem rather than the manifest under test. */
function shippedTags(): string[] {
	return readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name);
}

const requireModule = createRequire(import.meta.url);
const realHashBackupFile = (requireModule("@/services/admin/database/backup-file-hash.utils") as typeof import("./backup-file-hash.utils"))
	.hashBackupFile;
let hashCalls = 0;

// The hash is the expensive step the cache exists to avoid. Count it without changing what it computes.
mockModuleWithRealExports("@/services/admin/database/backup-file-hash.utils", {
	hashBackupFile: (path: string) => {
		hashCalls++;

		return realHashBackupFile(path);
	},
});

// The real stat is captured before the mock lands: the override delegates to
// it unless a test installs a behavior for particular backup files.
const realStatWithTimeout = actualStatWithTimeout;
type StatBehavior = (path: string) => Promise<Awaited<ReturnType<typeof actualStatWithTimeout>>>;
let statBehavior: StatBehavior | null = null;

mockModuleWithRealExports("@/utils/filesystem/file.utils", {
	statWithTimeout: (path: string) => {
		if (statBehavior) return statBehavior(path);

		return realStatWithTimeout(path);
	},
});
afterAll(() => restoreModuleMocks());

beforeAll(() => databaseFactory.migrate());

describe("DatabaseBackupService", () => {
	it("creates a backup that opens as a sound SQLite file of the reported size, and lists it", async () => {
		const backup = await databaseBackupService.createBackup();
		const backupPath = join(serverConfig.paths.backups, backup.fileName);

		try {
			expect(backup.fileName).toMatch(BACKUP_NAME_PATTERN);
			expect(backup.sizeBytes).toBe((await stat(backupPath)).size);
			// A backup is a full database copy: file, manifest and folder are owner-only.
			expect((await stat(backupPath)).mode & 0o777).toBe(0o600);
			expect((await stat(backupManifestPath(backupPath))).mode & 0o777).toBe(0o600);
			expect((await stat(serverConfig.paths.backups)).mode & 0o777).toBe(0o700);
			const snapshot = new Database(backupPath, { readonly: true });
			try {
				expect(snapshot.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
			} finally {
				snapshot.close();
			}
			expect((await databaseBackupService.listBackups()).some((item) => item.fileName === backup.fileName)).toBe(true);
		} finally {
			// A failed assertion must not leave the backup behind in the shared backups folder.
			await databaseBackupService.deleteBackup(backup.fileName);
		}
	});

	it("lists a newly created backup with a manifest that describes its file", async () => {
		const backup = await databaseBackupService.createBackup();
		const backupPath = join(serverConfig.paths.backups, backup.fileName);

		try {
			expect(backup.manifestStatus).toBe("valid");
			expect(existsSync(backupManifestPath(backupPath))).toBe(true);

			const manifest = JSON.parse(await Bun.file(backupManifestPath(backupPath)).text());
			expect(manifest).toMatchObject({
				formatVersion: 1,
				sizeBytes: (await stat(backupPath)).size,
				createdAt: backup.createdAt,
				serverVersion: SERVER_VERSION,
			});
			expect(manifest.sha256).toMatch(SHA256_PATTERN);
			expect(shippedTags()).toContain(manifest.schemaVersion ?? "");
			expect((await databaseBackupService.listBackups()).find((item) => item.fileName === backup.fileName)?.manifestStatus).toBe("valid");
		} finally {
			await databaseBackupService.deleteBackup(backup.fileName);
		}
	});

	it("reads the latest backup summary without hashing the file", async () => {
		const backup = await databaseBackupService.createBackup();
		const backupPath = join(serverConfig.paths.backups, backup.fileName);
		const hashesAfterCreate = hashCalls;

		try {
			const summary = await databaseBackupService.getLatestBackupSummary();

			expect(summary?.status).toBe("valid");
			expect(hashCalls).toBe(hashesAfterCreate);

			// A size that no longer matches the manifest is still caught without a checksum pass.
			expect((await readBackupManifestSummary(backupPath)).status).toBe("valid");
			await writeFile(backupPath, Buffer.concat([Buffer.from(await readFile(backupPath)), Buffer.from([0])]));
			expect((await readBackupManifestSummary(backupPath)).status).toBe("invalid");
			expect(hashCalls).toBe(hashesAfterCreate);
		} finally {
			await databaseBackupService.deleteBackup(backup.fileName);
		}
	});

	it("reuses one verification for an unchanged backup and re-hashes after a change", async () => {
		const backup = await databaseBackupService.createBackup();
		const backupPath = join(serverConfig.paths.backups, backup.fileName);
		const hashesAfterCreate = hashCalls;

		try {
			await databaseBackupService.listBackups();
			await databaseBackupService.listBackups();
			expect(hashCalls).toBe(hashesAfterCreate);

			const bytes = Buffer.from(await readFile(backupPath));
			bytes[24] = (bytes[24] ?? 0) ^ 0x01;
			const changedAt = new Date(Date.now() + 10_000);
			await writeFile(backupPath, bytes);
			await utimes(backupPath, changedAt, changedAt);

			const listed = (await databaseBackupService.listBackups()).find((item) => item.fileName === backup.fileName);
			expect(listed?.manifestStatus).toBe("invalid");
			expect(hashCalls).toBe(hashesAfterCreate + 1);
		} finally {
			await databaseBackupService.deleteBackup(backup.fileName);
		}
	});
});

describe("DatabaseBackupService abandoned staging", () => {
	it("sweeps staging files older than a day during rotation and leaves fresh staging untouched", async () => {
		const backupsDir = serverConfig.paths.backups;
		await mkdir(backupsDir, { recursive: true });
		const oldStagingPath = join(backupsDir, ".upload-abandoned-old.tmp");
		const freshStagingPath = join(backupsDir, ".upload-abandoned-fresh.tmp");
		await writeFile(oldStagingPath, "abandoned staging");
		const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
		await utimes(oldStagingPath, twoDaysAgo, twoDaysAgo);
		await writeFile(freshStagingPath, "live staging");

		let backup: Awaited<ReturnType<typeof databaseBackupService.createBackup>> | undefined;
		try {
			backup = await databaseBackupService.createBackup();

			expect(backup.fileName).toMatch(BACKUP_NAME_PATTERN);
			expect(existsSync(oldStagingPath)).toBe(false);
			expect(existsSync(freshStagingPath)).toBe(true);
		} finally {
			await rm(freshStagingPath, { force: true });
			await rm(oldStagingPath, { force: true });
			if (backup) await databaseBackupService.deleteBackup(backup.fileName);
		}
	});

	it("sweeps SFTP verification downloads older than a day during rotation and leaves a fresh one untouched", async () => {
		const backupsDir = serverConfig.paths.backups;
		await mkdir(backupsDir, { recursive: true });
		const oldDownloadPath = join(
			backupsDir,
			".rv-sftp-reelvault_backup_2026-01-01_00-00-00-000.sqlite.123e4567-e89b-12d3-a456-426614174000.tmp",
		);
		const freshDownloadPath = join(
			backupsDir,
			".rv-sftp-reelvault_backup_2026-01-02_00-00-00-000.sqlite.123e4567-e89b-12d3-a456-426614174001.tmp",
		);
		await writeFile(oldDownloadPath, "abandoned verification download");
		const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
		await utimes(oldDownloadPath, twoDaysAgo, twoDaysAgo);
		await writeFile(freshDownloadPath, "live verification download");

		let backup: Awaited<ReturnType<typeof databaseBackupService.createBackup>> | undefined;
		try {
			backup = await databaseBackupService.createBackup();

			expect(backup.fileName).toMatch(BACKUP_NAME_PATTERN);
			expect(existsSync(oldDownloadPath)).toBe(false);
			expect(existsSync(freshDownloadPath)).toBe(true);
		} finally {
			await rm(freshDownloadPath, { force: true });
			await rm(oldDownloadPath, { force: true });
			if (backup) await databaseBackupService.deleteBackup(backup.fileName);
		}
	});

	it("sweeps abandoned backup manifest copies older than a day during rotation and leaves a fresh one untouched", async () => {
		const backupsDir = serverConfig.paths.backups;
		await mkdir(backupsDir, { recursive: true });
		const oldManifestPath = join(
			backupsDir,
			"reelvault_backup_2026-01-01_00-00-00-000.sqlite.manifest.json.123e4567-e89b-12d3-a456-426614174000.tmp",
		);
		const freshManifestPath = join(
			backupsDir,
			"reelvault_backup_2026-01-02_00-00-00-000.sqlite.manifest.json.123e4567-e89b-12d3-a456-426614174001.tmp",
		);
		await writeFile(oldManifestPath, "abandoned manifest copy");
		const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
		await utimes(oldManifestPath, twoDaysAgo, twoDaysAgo);
		await writeFile(freshManifestPath, "live manifest copy");

		let backup: Awaited<ReturnType<typeof databaseBackupService.createBackup>> | undefined;
		try {
			backup = await databaseBackupService.createBackup();

			expect(backup.fileName).toMatch(BACKUP_NAME_PATTERN);
			expect(existsSync(oldManifestPath)).toBe(false);
			expect(existsSync(freshManifestPath)).toBe(true);
		} finally {
			await rm(freshManifestPath, { force: true });
			await rm(oldManifestPath, { force: true });
			if (backup) await databaseBackupService.deleteBackup(backup.fileName);
		}
	});
});

describe("DatabaseBackupService manifest checks", () => {
	it("hashes a changed backup once for concurrent listings", async () => {
		const backup = await databaseBackupService.createBackup();
		const backupPath = join(serverConfig.paths.backups, backup.fileName);

		try {
			const bytes = Buffer.from(await readFile(backupPath));
			bytes[24] = (bytes[24] ?? 0) ^ 0x01;
			const changedAt = new Date(Date.now() + 20_000);
			await writeFile(backupPath, bytes);
			await utimes(backupPath, changedAt, changedAt);
			const hashesBefore = hashCalls;

			const listings = await Promise.all([
				databaseBackupService.listBackups(),
				databaseBackupService.listBackups(),
				databaseBackupService.listBackups(),
			]);

			expect(hashCalls - hashesBefore).toBe(1);
			for (const listing of listings) {
				expect(listing.find((item) => item.fileName === backup.fileName)?.manifestStatus).toBe("invalid");
			}
		} finally {
			await databaseBackupService.deleteBackup(backup.fileName);
		}
	});

	it("hashes a new backup once while it is created, and not again on the listing that follows", async () => {
		const hashesBefore = hashCalls;
		const backup = await databaseBackupService.createBackup();

		try {
			// The manifest write hashes the file once; verification compares the sidecar on disk with
			// the manifest just written, and the verified result is kept for the listing.
			expect(hashCalls - hashesBefore).toBe(1);
			expect((await databaseBackupService.listBackups()).find((item) => item.fileName === backup.fileName)?.manifestStatus).toBe("valid");
			expect(hashCalls - hashesBefore).toBe(1);
		} finally {
			await databaseBackupService.deleteBackup(backup.fileName);
		}
	});
});

async function writeSummaryBackup(name: string, at: Date): Promise<string> {
	const path = join(serverConfig.paths.backups, name);

	// awaits: sequential — the folder exists before the file is written and stamped
	await mkdir(serverConfig.paths.backups, { recursive: true });
	await writeFile(path, "sqlite-bytes");
	await utimes(path, at, at);

	return path;
}

/** Backup names in the order the service lists them, read back from the folder. */
function listedSqliteNames(): string[] {
	return readdirSync(serverConfig.paths.backups, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".sqlite"))
		.map((entry) => entry.name);
}

async function removeSummaryBackups(names: readonly string[]): Promise<void> {
	for (const name of names) {
		const path = join(serverConfig.paths.backups, name);
		// awaits: sequential — the backup goes before its manifest sidecar
		await rm(path, { force: true });
		await rm(backupManifestPath(path), { force: true });
	}
}

function backupPathAtRank(names: readonly string[], rank: number): string {
	const name = names[rank];
	if (name === undefined) throw new Error(`No listed backup at rank ${rank}`);

	return join(serverConfig.paths.backups, name);
}

interface SummaryFailureSpec {
	rank: number;
	delayMs?: number;
	error: Error;
}

/** Writes the named backups, fails the listed ranks' stats, and returns what the summary settles with. */
async function captureSummaryStatOutcome(names: readonly string[], failures: readonly SummaryFailureSpec[]): Promise<unknown> {
	const base = Date.parse("2026-01-01T03:04:05.000Z");
	for (const [index, name] of names.entries()) await writeSummaryBackup(name, new Date(base + index * 60_000));

	const listed = listedSqliteNames();
	const failureByPath = new Map<string, SummaryFailureSpec>();
	for (const failure of failures) failureByPath.set(backupPathAtRank(listed, failure.rank), failure);
	statBehavior = async (path) => {
		const failure = failureByPath.get(path);
		if (failure) {
			if (failure.delayMs) await Bun.sleep(failure.delayMs);
			throw failure.error;
		}

		return await realStatWithTimeout(path);
	};

	try {
		return await databaseBackupService.getLatestBackupSummary();
	} catch (error) {
		return error;
	} finally {
		await removeSummaryBackups(names);
	}
}

describe("DatabaseBackupService heartbeat and manifest timestamps", () => {
	it("reports manifest.createdAt over the file mtime for listings and the latest summary", async () => {
		const backup = await databaseBackupService.createBackup();
		const backupPath = join(serverConfig.paths.backups, backup.fileName);
		try {
			const future = new Date("2035-01-01T00:00:00.000Z");
			await utimes(backupPath, future, future);

			const listed = (await databaseBackupService.listBackups()).find((item) => item.fileName === backup.fileName);
			const summary = await databaseBackupService.getLatestBackupSummary();

			expect(listed?.createdAt).toBe(backup.createdAt);
			expect(summary?.createdAt).toBe(backup.createdAt);
		} finally {
			await databaseBackupService.deleteBackup(backup.fileName);
		}
	});

	it("seeds the heartbeat from the newest valid backup on disk", async () => {
		const stamp = "2026-02-03T04:05:06.000Z";
		const list = stubMethod(databaseBackupService, "listBackups", async () => [
			{
				fileName: "reelvault_backup_newer_invalid.sqlite",
				filePath: "/backups/newer-invalid.sqlite",
				sizeBytes: 1,
				createdAt: "2026-03-01T00:00:00.000Z",
				manifestStatus: "invalid" as const,
			},
			{
				fileName: "reelvault_backup_valid.sqlite",
				filePath: "/backups/valid.sqlite",
				sizeBytes: 1,
				createdAt: stamp,
				manifestStatus: "valid" as const,
			},
		]);
		try {
			await databaseBackupService.seedHeartbeatFromDisk();

			expect(databaseBackupService.getHeartbeat()).toEqual({ lastRunAt: stamp, lastSuccessAt: stamp, lastFailureAt: null });
		} finally {
			list.restore();
		}
	});
});

describe("DatabaseBackupService latest backup summary failures", () => {
	afterEach(() => {
		statBehavior = null;
	});

	it("replays the earliest listed backup's stat failure when a later backup fails sooner", async () => {
		const earliestFailure = new Error("earliest stat failed");
		const laterFailure = new Error("later stat failed");

		await expect(
			captureSummaryStatOutcome(
				["replay-a.sqlite", "replay-b.sqlite", "replay-c.sqlite", "replay-d.sqlite"],
				[
					{ rank: 0, delayMs: 60, error: earliestFailure },
					{ rank: 2, error: laterFailure },
				],
			),
		).resolves.toBe(earliestFailure);
	});

	it("throws the middle backup's stat timeout when the last backup fails sooner", async () => {
		const timeoutFailure = new PromiseTimeoutError("stat backup exceeded 15000ms timeout");
		const laterFailure = new Error("later stat failed");

		await expect(
			captureSummaryStatOutcome(
				["timeout-a.sqlite", "timeout-b.sqlite", "timeout-c.sqlite", "timeout-d.sqlite"],
				[
					{ rank: 1, delayMs: 40, error: timeoutFailure },
					{ rank: 3, error: laterFailure },
				],
			),
		).resolves.toBe(timeoutFailure);
	});

	it("skips a listed backup that vanishes before its stat and summarizes the newest remaining one", async () => {
		await writeSummaryBackup("vanish-old.sqlite", new Date("2026-01-01T03:04:05.000Z"));
		const newestPath = await writeSummaryBackup("vanish-new.sqlite", new Date("2026-01-02T03:04:05.000Z"));
		const missingFailure = Object.assign(new Error("ENOENT: no such file or directory, stat 'vanish.sqlite'"), { code: "ENOENT" });
		statBehavior = async (path) => {
			if (path !== newestPath) throw missingFailure;

			return await realStatWithTimeout(path);
		};

		try {
			await expect(databaseBackupService.getLatestBackupSummary()).resolves.toEqual({
				createdAt: "2026-01-02T03:04:05.000Z",
				status: "legacy",
			});
		} finally {
			await removeSummaryBackups(["vanish-old.sqlite", "vanish-new.sqlite"]);
		}
	});

	it("throws the first listed backup's failure when a later backup also fails immediately", async () => {
		const firstFailure = new Error("first stat failed");
		const laterFailure = new Error("later stat failed");

		await expect(
			captureSummaryStatOutcome(
				["first-a.sqlite", "first-b.sqlite", "first-c.sqlite"],
				[
					{ rank: 0, error: firstFailure },
					{ rank: 1, error: laterFailure },
				],
			),
		).resolves.toBe(firstFailure);
	});

	it("starts no stats past the wave containing the earliest failure", async () => {
		const names = ["wave-a.sqlite", "wave-b.sqlite", "wave-c.sqlite", "wave-d.sqlite", "wave-e.sqlite", "wave-f.sqlite"];
		const base = Date.parse("2026-01-01T03:04:05.000Z");
		for (const [index, name] of names.entries()) await writeSummaryBackup(name, new Date(base + index * 60_000));

		const listed = listedSqliteNames();
		const firstFailure = new Error("first stat failed");
		const laterFailure = new Error("later stat failed");
		const firstPath = backupPathAtRank(listed, 0);
		const laterPath = backupPathAtRank(listed, 1);
		const startedPaths: string[] = [];
		// Two per wave: the first wave holds ranks 0-1, so ranks 2-5 must never be statted.
		const ioStub = stubMethod(systemResourcesService, "getIoConcurrency", () => 2);
		statBehavior = async (path) => {
			startedPaths.push(path);
			if (path === firstPath) {
				await Bun.sleep(60);
				throw firstFailure;
			}
			if (path === laterPath) throw laterFailure;

			return await realStatWithTimeout(path);
		};

		let caught: unknown;
		try {
			await databaseBackupService.getLatestBackupSummary();
		} catch (error) {
			caught = error;
		} finally {
			ioStub.restore();
			await removeSummaryBackups(names);
		}

		expect(caught).toBe(firstFailure);
		expect(startedPaths.toSorted()).toEqual([firstPath, laterPath].toSorted());
	});
});

describe("DatabaseBackupService latest backup summary selection", () => {
	afterEach(() => {
		statBehavior = null;
	});

	it("returns no summary when the backups folder holds no backups", async () => {
		await rm(serverConfig.paths.backups, { recursive: true, force: true });

		await expect(databaseBackupService.getLatestBackupSummary()).resolves.toBeNull();
	});

	it("returns the newest backup summary when the newest stat finishes last", async () => {
		await writeSummaryBackup("newest-a.sqlite", new Date("2026-01-01T03:04:05.000Z"));
		const newestPath = await writeSummaryBackup("newest-b.sqlite", new Date("2026-01-02T03:04:05.000Z"));
		await writeSummaryBackup("newest-c.sqlite", new Date("2026-01-01T12:00:00.000Z"));
		statBehavior = async (path) => {
			if (path === newestPath) await Bun.sleep(60);

			return await realStatWithTimeout(path);
		};

		try {
			await expect(databaseBackupService.getLatestBackupSummary()).resolves.toEqual({
				createdAt: "2026-01-02T03:04:05.000Z",
				status: "legacy",
			});
		} finally {
			await removeSummaryBackups(["newest-a.sqlite", "newest-b.sqlite", "newest-c.sqlite"]);
		}
	});

	it("prefers the earlier listed backup when two backups share the newest time", async () => {
		const tiedAt = new Date("2026-01-03T04:05:06.000Z");
		await writeSummaryBackup("tie-a.sqlite", tiedAt);
		await writeSummaryBackup("tie-b.sqlite", tiedAt);
		await writeSummaryBackup("tie-old.sqlite", new Date("2026-01-01T00:00:00.000Z"));
		const listed = listedSqliteNames();
		const earlierTied = listed.find((name) => name === "tie-a.sqlite" || name === "tie-b.sqlite");
		if (earlierTied === undefined) throw new Error("Tied backup missing from listing");

		// A malformed sidecar marks the earlier tied backup invalid; the later tied backup stays legacy.
		await writeFile(join(serverConfig.paths.backups, `${earlierTied}.manifest.json`), "{not json");

		try {
			await expect(databaseBackupService.getLatestBackupSummary()).resolves.toEqual({
				createdAt: "2026-01-03T04:05:06.000Z",
				status: "invalid",
			});
		} finally {
			await removeSummaryBackups(["tie-a.sqlite", "tie-b.sqlite", "tie-old.sqlite"]);
		}
	});

	it("leaves no stale manifest verdict behind when a backup path is reused after deletion", async () => {
		await mkdir(serverConfig.paths.backups, { recursive: true });
		const fileName = "reused-path-probe.sqlite";
		const backupPath = join(serverConfig.paths.backups, fileName);
		// A whole-second mtime survives the delete/recreate round-trip exactly, so
		// the replacement file presents the same size and mtime the cache keyed on.
		const mtime = new Date("2026-01-01T00:00:00.000Z");

		try {
			await writeFile(backupPath, "reelvault reused path probe bytes\n");
			await utimes(backupPath, mtime, mtime);
			const manifest = await writeBackupManifest(backupPath);
			await rememberBackupManifestInspection(backupPath, { status: "valid", manifest });
			const before = await stat(backupPath);
			expect(await cachedBackupManifestInspection(backupPath)).toMatchObject({ status: "valid" });

			expect(await databaseBackupService.deleteBackup(fileName)).toBe(true);

			await writeFile(backupPath, "x".repeat(before.size));
			await utimes(backupPath, mtime, mtime);
			const after = await stat(backupPath);
			expect(after.size).toBe(before.size);
			expect(after.mtimeMs).toBe(before.mtimeMs);

			// No sidecar follows the replacement, so a fresh inspection is legacy;
			// a remembered verdict would still claim the deleted file was valid.
			expect(await cachedBackupManifestInspection(backupPath)).toEqual({ status: "legacy" });
		} finally {
			await rm(backupPath, { force: true });
			await rm(backupManifestPath(backupPath), { force: true });
		}
	});
});

describe("DatabaseBackupService partial backups and rotation", () => {
	it("removes a partial backup file and its journal when VACUUM INTO fails", async () => {
		const backupsDir = serverConfig.paths.backups;
		await mkdir(backupsDir, { recursive: true });
		const partialPath = join(backupsDir, "reelvault_backup_2026-01-01_12-00-00-000.sqlite");
		const journalPath = `${partialPath}-journal`;
		const stub = stubMethod(databaseMaintenanceRepository, "backup", async (targetPath: string) => {
			await writeFile(targetPath, "partial bytes");
			await writeFile(`${targetPath}-journal`, "journal bytes");
			throw Object.assign(new Error("disk full"), { code: "database.backup_failed" });
		});

		try {
			await expect(databaseBackupService.createBackup()).rejects.toBeDefined();
			expect(existsSync(partialPath)).toBe(false);
			expect(existsSync(journalPath)).toBe(false);
		} finally {
			stub.restore();
			await rm(partialPath, { force: true });
			await rm(journalPath, { force: true });
		}
	});

	it("does not count a manifestless partial snapshot toward retention and keeps the verified backups", async () => {
		systemSettingsStore.setRuntimeValue("system.database.backupRetentionCount", 2);
		const backupsDir = serverConfig.paths.backups;
		const first = await databaseBackupService.createBackup();
		const second = await databaseBackupService.createBackup();
		const partialPath = join(backupsDir, "reelvault_backup_partial_probe.sqlite");
		await writeFile(partialPath, "partial snapshot");
		const future = new Date(Date.now() + 60_000);
		await utimes(partialPath, future, future);
		let third: Awaited<ReturnType<typeof databaseBackupService.createBackup>> | undefined;

		try {
			third = await databaseBackupService.createBackup();

			expect(existsSync(partialPath)).toBe(true);
			expect(existsSync(join(backupsDir, third.fileName))).toBe(true);
			expect(existsSync(join(backupsDir, second.fileName))).toBe(true);
			expect(existsSync(join(backupsDir, first.fileName))).toBe(false);
		} finally {
			await rm(partialPath, { force: true });
			for (const backup of [first, second, third]) {
				if (backup) await databaseBackupService.deleteBackup(backup.fileName);
			}
		}
	});

	it("serializes concurrent backup requests so two VACUUM INTO runs never overlap", async () => {
		let active = 0;
		let maxActive = 0;
		const backupStub = stubMethod(databaseMaintenanceRepository, "backup", async (targetPath: string) => {
			active++;
			maxActive = Math.max(maxActive, active);
			await Bun.sleep(20);
			await writeFile(targetPath, "sqlite-stream-bytes");
			active--;
		});
		const verifyStub = stubMethod(databaseMaintenanceRepository, "verifyBackupFile", () => Promise.resolve(true));
		let first: Awaited<ReturnType<typeof databaseBackupService.createBackup>> | undefined;
		let second: Awaited<ReturnType<typeof databaseBackupService.createBackup>> | undefined;

		try {
			[first, second] = await Promise.all([databaseBackupService.createBackup(), databaseBackupService.createBackup()]);

			expect(maxActive).toBe(1);
			expect(first.fileName).not.toBe(second.fileName);
		} finally {
			backupStub.restore();
			verifyStub.restore();
			for (const backup of [first, second]) {
				if (backup) await databaseBackupService.deleteBackup(backup.fileName);
			}
		}
	});
});

describe("DatabaseBackupService upload serialization and restore protection", () => {
	afterEach(() => {
		systemSettingsStore.deleteRuntimeValues(["system.database.backupRetentionCount", "system.database.backupUploadEnabled"]);
	});

	it("an upload waits for an in-progress backup before it runs", async () => {
		systemSettingsStore.setRuntimeValue("system.database.backupUploadEnabled", true);
		const backupsDir = serverConfig.paths.backups;
		await mkdir(backupsDir, { recursive: true });
		let releaseBackup: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			releaseBackup = resolve;
		});
		let markEntered: (() => void) | undefined;
		const entered = new Promise<void>((resolve) => {
			markEntered = resolve;
		});
		const backupStub = stubMethod(databaseMaintenanceRepository, "backup", async (targetPath: string) => {
			markEntered?.();
			await gate;
			await writeFile(targetPath, "sqlite-stream-bytes");
		});
		const verifyStub = stubMethod(databaseMaintenanceRepository, "verifyBackupFile", () => Promise.resolve(true));
		const uploadPath = join(backupsDir, "upload-source.sqlite");
		const uploadDb = new Database(uploadPath);
		uploadDb.run("CREATE TABLE __drizzle_migrations (id INTEGER)");
		uploadDb.close();
		const upload = new File([await Bun.file(uploadPath).arrayBuffer()], "server.sqlite");
		let created: Awaited<ReturnType<typeof databaseBackupService.createBackup>> | undefined;
		let uploaded: Awaited<ReturnType<typeof databaseBackupService.uploadBackup>> | undefined;
		let uploadResolved = false;

		try {
			const backupPromise = databaseBackupService.createBackup();
			await entered;
			const uploadPromise = databaseBackupService.uploadBackup(upload).then((backup) => {
				uploadResolved = true;

				return backup;
			});
			await Bun.sleep(20);
			expect(uploadResolved).toBe(false);

			releaseBackup?.();
			[created, uploaded] = await Promise.all([backupPromise, uploadPromise]);
			expect(created.fileName).not.toBe(uploaded.fileName);
		} finally {
			releaseBackup?.();
			backupStub.restore();
			verifyStub.restore();
			await rm(uploadPath, { force: true });
			for (const backup of [created, uploaded]) {
				if (backup) await databaseBackupService.deleteBackup(backup.fileName);
			}
		}
	});

	it("upload-triggered rotation keeps the restore source and pre-restore backup protected", async () => {
		systemSettingsStore.setRuntimeValue("system.database.backupRetentionCount", 1);
		systemSettingsStore.setRuntimeValue("system.database.backupUploadEnabled", true);
		const backupsDir = serverConfig.paths.backups;
		const source = await databaseBackupService.createBackup();
		const preRestore = await databaseBackupService.createBackup({ protectedFileNames: [source.fileName] });
		databaseBackupService.protectBackupFiles([source.fileName, preRestore.fileName]);
		const uploadPath = join(backupsDir, "upload-source.sqlite");
		const uploadDb = new Database(uploadPath);
		uploadDb.run("CREATE TABLE __drizzle_migrations (id INTEGER)");
		uploadDb.close();
		const upload = new File([await Bun.file(uploadPath).arrayBuffer()], "server.sqlite");
		let uploaded: Awaited<ReturnType<typeof databaseBackupService.uploadBackup>> | undefined;

		try {
			uploaded = await databaseBackupService.uploadBackup(upload);

			expect(existsSync(join(backupsDir, source.fileName))).toBe(true);
			expect(existsSync(join(backupsDir, preRestore.fileName))).toBe(true);
			expect(existsSync(join(backupsDir, uploaded.fileName))).toBe(true);
		} finally {
			systemSettingsStore.setRuntimeValue("system.database.backupUploadEnabled", false);
			await rm(uploadPath, { force: true });
			for (const backup of [source, preRestore, uploaded]) {
				if (backup) await databaseBackupService.deleteBackup(backup.fileName);
			}
		}
	});

	it("keeps the backup a restore is about to use when rotation runs for the pre-restore backup", async () => {
		systemSettingsStore.setRuntimeValue("system.database.backupRetentionCount", 1);
		const backupsDir = serverConfig.paths.backups;
		const source = await databaseBackupService.createBackup();
		let preRestore: Awaited<ReturnType<typeof databaseBackupService.createBackup>> | undefined;

		try {
			preRestore = await databaseBackupService.createBackup({ protectedFileNames: [source.fileName] });

			expect(existsSync(join(backupsDir, source.fileName))).toBe(true);
			expect(existsSync(join(backupsDir, preRestore.fileName))).toBe(true);
		} finally {
			for (const backup of [source, preRestore]) {
				if (backup) await databaseBackupService.deleteBackup(backup.fileName);
			}
		}
	});
});

describe("DatabaseBackupService retention pools", () => {
	afterEach(() => {
		setSystemTime();
		systemSettingsStore.deleteRuntimeValues([
			"system.database.backupRetentionCount",
			"system.database.backupUploadEnabled",
			"paths.backups",
		]);
	});

	it("automated rotation leaves manual, upload, pre-update, pre-restore and migration backups untouched", async () => {
		const fixtureRoot = await mkdtemp(join(tmpdir(), "rv-retention-pools-"));
		const backupsDir = join(fixtureRoot, "backups");
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		systemSettingsStore.setRuntimeValue("system.database.backupRetentionCount", 1);
		const created: string[] = [];
		const copied: string[] = [];
		try {
			setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
			const oldAutomated = await databaseBackupService.createBackup({ kind: "automated" });
			created.push(oldAutomated.fileName);
			setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
			for (const kind of ["manual", "pre_update", "pre_restore"] as const) {
				const backup = await databaseBackupService.createBackup({ kind });
				created.push(backup.fileName);
			}
			const uploadName = "reelvault_backup_upload_2026-01-02_00-00-00-000.sqlite";
			const migrationName = "pre-migration-2026-01-02T00-00-00-000Z.sqlite";
			for (const name of [uploadName, migrationName]) {
				copied.push(name);
				await copyFile(join(backupsDir, oldAutomated.fileName), join(backupsDir, name));
				await copyFile(backupManifestPath(join(backupsDir, oldAutomated.fileName)), backupManifestPath(join(backupsDir, name)));
			}

			setSystemTime(new Date("2026-01-03T00:00:00.000Z"));
			const newest = await databaseBackupService.createBackup({ kind: "automated" });
			created.push(newest.fileName);

			expect(existsSync(join(backupsDir, oldAutomated.fileName))).toBe(false);
			expect(existsSync(join(backupsDir, newest.fileName))).toBe(true);
			for (const name of [...created.slice(1), ...copied]) {
				expect(existsSync(join(backupsDir, name))).toBe(true);
			}
		} finally {
			for (const name of [...created, ...copied]) await databaseBackupService.deleteBackup(name);
			await rm(fixtureRoot, { recursive: true, force: true });
		}
	});

	it("protects the newest verified automated backup when a newer copy has an invalid manifest", async () => {
		const fixtureRoot = await mkdtemp(join(tmpdir(), "rv-retention-protect-"));
		const backupsDir = join(fixtureRoot, "backups");
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		systemSettingsStore.setRuntimeValue("system.database.backupRetentionCount", 1);
		systemSettingsStore.setRuntimeValue("system.database.backupUploadEnabled", true);
		const source = await databaseBackupService.createBackup({ kind: "automated" });
		const oldest = "reelvault_backup_2026-01-01_00-00-00-000.sqlite";
		const middle = "reelvault_backup_2026-01-02_00-00-00-000.sqlite";
		const newestInvalid = "reelvault_backup_2026-01-03_00-00-00-000.sqlite";
		const copies = [oldest, middle, newestInvalid];
		let uploaded: Awaited<ReturnType<typeof databaseBackupService.uploadBackup>> | undefined;
		try {
			for (const name of copies) {
				await copyFile(join(backupsDir, source.fileName), join(backupsDir, name));
				await copyFile(backupManifestPath(join(backupsDir, source.fileName)), backupManifestPath(join(backupsDir, name)));
			}
			const times = [
				[oldest, new Date("2026-01-01T00:00:00.000Z")],
				[middle, new Date("2026-01-02T00:00:00.000Z")],
				[newestInvalid, new Date("2026-01-03T00:00:00.000Z")],
			] as const;
			const sourceTime = new Date("2025-12-31T00:00:00.000Z");
			await utimes(join(backupsDir, source.fileName), sourceTime, sourceTime);
			for (const [name, at] of times) await utimes(join(backupsDir, name), at, at);
			await writeFile(backupManifestPath(join(backupsDir, newestInvalid)), "{broken");

			const uploadPath = join(fixtureRoot, "upload-source.sqlite");
			const uploadDb = new Database(uploadPath);
			uploadDb.run("CREATE TABLE __drizzle_migrations (id INTEGER)");
			uploadDb.close();
			uploaded = await databaseBackupService.uploadBackup(new File([await Bun.file(uploadPath).arrayBuffer()], "backup.sqlite"));

			expect(existsSync(join(backupsDir, oldest))).toBe(false);
			expect(existsSync(join(backupsDir, middle))).toBe(true);
			expect(existsSync(join(backupsDir, newestInvalid))).toBe(true);
			expect(existsSync(join(backupsDir, uploaded.fileName))).toBe(true);
		} finally {
			await databaseBackupService.deleteBackup(source.fileName);
			for (const name of copies) await databaseBackupService.deleteBackup(name);
			if (uploaded) await databaseBackupService.deleteBackup(uploaded.fileName);
			await rm(fixtureRoot, { recursive: true, force: true });
		}
	});
});

describe("DatabaseBackupService retention checksum and history protection", () => {
	afterEach(() => {
		setSystemTime();
		systemSettingsStore.deleteRuntimeValues([
			"system.database.backupRetentionCount",
			"system.database.backupUploadEnabled",
			"paths.backups",
		]);
	});

	it("does not protect a same-size checksum-corrupted newest copy and keeps the newest valid copy", async () => {
		const fixtureRoot = await mkdtemp(join(tmpdir(), "rv-retention-checksum-"));
		const backupsDir = join(fixtureRoot, "backups");
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		systemSettingsStore.setRuntimeValue("system.database.backupRetentionCount", 1);
		systemSettingsStore.setRuntimeValue("system.database.backupUploadEnabled", true);
		const source = await databaseBackupService.createBackup({ kind: "automated" });
		const oldest = "reelvault_backup_2026-01-01_00-00-00-000.sqlite";
		const middle = "reelvault_backup_2026-01-02_00-00-00-000.sqlite";
		const newestCorrupt = "reelvault_backup_2026-01-03_00-00-00-000.sqlite";
		const copies = [oldest, middle, newestCorrupt];
		let uploaded: Awaited<ReturnType<typeof databaseBackupService.uploadBackup>> | undefined;
		try {
			for (const name of copies) {
				await copyFile(join(backupsDir, source.fileName), join(backupsDir, name));
				await copyFile(backupManifestPath(join(backupsDir, source.fileName)), backupManifestPath(join(backupsDir, name)));
			}
			// Same byte length, different content: the cheap manifest summary still looks valid, only the checksum catches it.
			const corruptPath = join(backupsDir, newestCorrupt);
			const corruptBytes = Buffer.from(await readFile(corruptPath));
			const last = corruptBytes.length - 1;
			corruptBytes[last] = (corruptBytes.at(-1) ?? 0) ^ 0xff;
			await writeFile(corruptPath, corruptBytes);
			const times = [
				[oldest, new Date("2026-01-01T00:00:00.000Z")],
				[middle, new Date("2026-01-02T00:00:00.000Z")],
				[newestCorrupt, new Date("2026-01-03T00:00:00.000Z")],
			] as const;
			const sourceTime = new Date("2025-12-31T00:00:00.000Z");
			await utimes(join(backupsDir, source.fileName), sourceTime, sourceTime);
			for (const [name, at] of times) await utimes(join(backupsDir, name), at, at);

			const uploadPath = join(fixtureRoot, "upload-source.sqlite");
			const uploadDb = new Database(uploadPath);
			uploadDb.run("CREATE TABLE __drizzle_migrations (id INTEGER)");
			uploadDb.close();
			uploaded = await databaseBackupService.uploadBackup(new File([await Bun.file(uploadPath).arrayBuffer()], "backup.sqlite"));

			expect(existsSync(join(backupsDir, oldest))).toBe(false);
			expect(existsSync(join(backupsDir, middle))).toBe(true);
			expect(existsSync(join(backupsDir, newestCorrupt))).toBe(true);
			expect(existsSync(join(backupsDir, uploaded.fileName))).toBe(true);
		} finally {
			await databaseBackupService.deleteBackup(source.fileName);
			for (const name of copies) await databaseBackupService.deleteBackup(name);
			if (uploaded) await databaseBackupService.deleteBackup(uploaded.fileName);
			await rm(fixtureRoot, { recursive: true, force: true });
		}
	});

	it("protects a legacy timestamped backup linked to update history", async () => {
		const fixtureRoot = await mkdtemp(join(tmpdir(), "rv-retention-linked-"));
		const backupsDir = join(fixtureRoot, "backups");
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		systemSettingsStore.setRuntimeValue("system.database.backupRetentionCount", 1);
		setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		const source = await databaseBackupService.createBackup({ kind: "automated" });
		const legacyName = "reelvault_backup_2025-12-31_00-00-00-000.sqlite";
		const legacyPath = join(backupsDir, legacyName);
		await copyFile(join(backupsDir, source.fileName), legacyPath);
		await copyFile(backupManifestPath(join(backupsDir, source.fileName)), backupManifestPath(legacyPath));
		const legacyTime = new Date("2025-12-31T00:00:00.000Z");
		await utimes(legacyPath, legacyTime, legacyTime);
		const stub = stubMethod(updateHistoryRepository, "listBackupFileNames", async () => [legacyName]);
		let newest: Awaited<ReturnType<typeof databaseBackupService.createBackup>> | undefined;
		try {
			setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
			newest = await databaseBackupService.createBackup({ kind: "automated" });

			expect(existsSync(legacyPath)).toBe(true);
			expect(existsSync(join(backupsDir, newest.fileName))).toBe(true);
		} finally {
			stub.restore();
			if (newest) await databaseBackupService.deleteBackup(newest.fileName);
			await databaseBackupService.deleteBackup(source.fileName);
			await databaseBackupService.deleteBackup(legacyName);
			await rm(fixtureRoot, { recursive: true, force: true });
		}
	});
});

describe("DatabaseBackupService latest verified backup summary", () => {
	afterEach(() => {
		setSystemTime();
		systemSettingsStore.deleteRuntimeValues(["paths.backups"]);
	});

	it("reports the newest verified manifest timestamp and skips a newer invalid copy", async () => {
		const fixtureRoot = await mkdtemp(join(tmpdir(), "rv-latest-verified-"));
		const backupsDir = join(fixtureRoot, "backups");
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		let first: Awaited<ReturnType<typeof databaseBackupService.createBackup>> | undefined;
		let second: Awaited<ReturnType<typeof databaseBackupService.createBackup>> | undefined;
		try {
			setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
			first = await databaseBackupService.createBackup();
			setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
			second = await databaseBackupService.createBackup();

			expect(await databaseBackupService.getLatestVerifiedBackupSummary()).toEqual({ createdAt: second.createdAt });

			await writeFile(backupManifestPath(join(backupsDir, second.fileName)), "{broken");
			expect(await databaseBackupService.getLatestVerifiedBackupSummary()).toEqual({ createdAt: first.createdAt });
		} finally {
			for (const backup of [first, second]) {
				if (backup) await databaseBackupService.deleteBackup(backup.fileName);
			}
			await rm(fixtureRoot, { recursive: true, force: true });
		}
	});

	it("skips a same-size checksum-corrupted copy even when its manifest still looks valid", async () => {
		const fixtureRoot = await mkdtemp(join(tmpdir(), "rv-latest-verified-checksum-"));
		const backupsDir = join(fixtureRoot, "backups");
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		let first: Awaited<ReturnType<typeof databaseBackupService.createBackup>> | undefined;
		let second: Awaited<ReturnType<typeof databaseBackupService.createBackup>> | undefined;
		try {
			setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
			first = await databaseBackupService.createBackup();
			setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
			second = await databaseBackupService.createBackup();
			const corruptPath = join(backupsDir, second.fileName);
			const corruptBytes = Buffer.from(await readFile(corruptPath));
			const last = corruptBytes.length - 1;
			corruptBytes[last] = (corruptBytes.at(-1) ?? 0) ^ 0xff;
			await writeFile(corruptPath, corruptBytes);

			expect(await databaseBackupService.getLatestVerifiedBackupSummary()).toEqual({ createdAt: first.createdAt });
		} finally {
			for (const backup of [first, second]) {
				if (backup) await databaseBackupService.deleteBackup(backup.fileName);
			}
			await rm(fixtureRoot, { recursive: true, force: true });
		}
	});
});
