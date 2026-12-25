import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { systemSettingsStore } from "@/config/system-settings.store";
import { inspectBackupManifest, rememberBackupManifestInspection } from "@/services/admin/database/backup-manifest.utils";
import { databaseBackupService } from "@/services/admin/database/database-backup.service";
import { DomainError } from "@/utils/errors/domain.errors";

import { createTestBackup, type TestBackup } from "../../../../../tests/helpers/backup-targets.fixture";
import { stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../../tests/helpers/module-mock.helper";
import { insertLibraries, insertLibraryPaths } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { backupTargetsService } from "./backup-targets.service";
import { BACKUP_TARGETS_SETTING_KEY } from "./backup-targets.validator";

mockModuleWithRealExports("@/services/admin/database/backup-targets/sftp-target.adapter", {
	uploadSftp: () => {
		throw new DomainError("internal", "SFTP tools are not installed", { code: "backup.target_unsupported" });
	},
	applySftpRetention: () => Promise.resolve([]),
	testSftp: () => Promise.resolve(),
});

const requireModule = createRequire(import.meta.url);
const { hashBackupFile: realHashBackupFile } = requireModule(
	"@/services/admin/database/backup-file-hash.utils",
) as typeof import("@/services/admin/database/backup-file-hash.utils");
const hashedPaths: string[] = [];
// The hash is the expensive step replication must not repeat. Count it without changing what it computes.
mockModuleWithRealExports("@/services/admin/database/backup-file-hash.utils", {
	hashBackupFile: (path: string) => {
		hashedPaths.push(path);

		return realHashBackupFile(path);
	},
});
afterAll(() => restoreModuleMocks());

function sourceHashCount(path: string): number {
	return hashedPaths.filter((hashed) => hashed === path).length;
}

async function copiedMatches(dir: string, fileName: string, sourcePath: string): Promise<boolean> {
	const copied = await readFile(join(dir, fileName));
	const source = await readFile(sourcePath);

	return copied.equals(source);
}

/** Mirrors the verified-backup path: inspect once, then remember that inspection for the next reader. */
async function verifyAndRemember(path: string): Promise<void> {
	const inspection = await inspectBackupManifest(path);
	await rememberBackupManifestInspection(path, inspection);
}

const active: TestBackup[] = [];
const targetDirs: string[] = [];
const stubs: Array<{ restore(): void }> = [];
const db = useTestDatabase();

afterEach(async () => {
	for (const backup of active.splice(0)) await backup.cleanup();
	for (const dir of targetDirs.splice(0)) await rm(dir, { recursive: true, force: true });
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.deleteRuntimeValues([BACKUP_TARGETS_SETTING_KEY]);
});

async function addTargetDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "rv-service-target-"));
	targetDirs.push(dir);

	return dir;
}

function configure(dir: string): void {
	systemSettingsStore.setRuntimeValue(
		BACKUP_TARGETS_SETTING_KEY,
		JSON.stringify([
			{ id: "nas", type: "local", dir, retentionCount: 2 },
			{ id: "remote", type: "sftp", host: "backup.example.com", username: "rv", privateKeyPath: "/keys/id_ed25519", remoteDir: "/backups" },
		]),
	);
}

const storedS3Target = {
	id: "cloud",
	type: "s3",
	endpoint: "https://s3.example.com",
	bucket: "rv",
	region: "eu",
	accessKeyId: "key",
	secretAccessKey: "super-secret-key",
	prefix: "",
	pathStyle: true,
	retentionCount: 4,
} as const;

test("lists configured targets with redacted secrets and empty status", () => {
	systemSettingsStore.setRuntimeValue(BACKUP_TARGETS_SETTING_KEY, JSON.stringify([storedS3Target]));

	const views = backupTargetsService.list();

	expect(views).toHaveLength(1);
	expect(views[0]?.target).toMatchObject({ id: "cloud", type: "s3", secretAccessKey: "***", retentionCount: 4 });
	expect(views[0]?.status).toEqual({ lastSuccessAt: null, lastFailureAt: null, lastErrorCode: null, ageMs: null });
	expect(JSON.stringify(views).includes("super-secret-key")).toBe(false);
});

test("replicates to every enabled target and reports an unsupported SFTP target separately", async () => {
	const backup = await createTestBackup();
	active.push(backup);
	const dir = await addTargetDir();
	configure(dir);

	const results = await backupTargetsService.replicate(backup.replication);

	expect(results).toEqual([
		{ id: "nas", ok: true, code: null, fileName: backup.replication.fileName },
		{ id: "remote", ok: false, code: "backup.target_unsupported", fileName: null },
	]);
	expect(await copiedMatches(dir, backup.replication.fileName, backup.replication.filePath)).toBe(true);
	expect(backupTargetsService.list()[1]?.status.lastErrorCode).toBe("backup.target_unsupported");
});

test("runs the latest verified backup to one target", async () => {
	const backup = await createTestBackup();
	active.push(backup);
	const dir = await addTargetDir();
	configure(dir);
	stubs.push(
		stubMethod(databaseBackupService, "listBackups", async () => [
			{
				fileName: backup.replication.fileName,
				filePath: backup.replication.filePath,
				sizeBytes: backup.replication.manifest.sizeBytes,
				createdAt: backup.replication.manifest.createdAt,
				manifestStatus: "valid" as const,
			},
		]),
	);

	const result = await backupTargetsService.run("nas", new AbortController().signal);

	expect(result).toEqual({ id: "nas", ok: true, code: null, fileName: backup.replication.fileName });
	expect(await copiedMatches(dir, backup.replication.fileName, backup.replication.filePath)).toBe(true);
});

test("replication performs no extra full hash of the source after verification", async () => {
	const backup = await createTestBackup();
	active.push(backup);
	const dir = await addTargetDir();
	configure(dir);
	await verifyAndRemember(backup.replication.filePath);
	const hashesBefore = sourceHashCount(backup.replication.filePath);

	const results = await backupTargetsService.replicate(backup.replication);

	expect(sourceHashCount(backup.replication.filePath) - hashesBefore).toBe(0);
	expect(await copiedMatches(dir, backup.replication.fileName, backup.replication.filePath)).toBe(true);
	expect(results).toEqual([
		{ id: "nas", ok: true, code: null, fileName: backup.replication.fileName },
		{ id: "remote", ok: false, code: "backup.target_unsupported", fileName: null },
	]);
});

test("refuses to replicate a backup changed since verification", async () => {
	const backup = await createTestBackup();
	active.push(backup);
	const dir = await addTargetDir();
	configure(dir);
	await verifyAndRemember(backup.replication.filePath);
	const bytes = Buffer.from(await readFile(backup.replication.filePath));
	bytes[24] = (bytes[24] ?? 0) ^ 0x01;
	const changedAt = new Date(Date.now() + 10_000);
	await writeFile(backup.replication.filePath, bytes);
	await utimes(backup.replication.filePath, changedAt, changedAt);
	const hashesBefore = sourceHashCount(backup.replication.filePath);

	const results = await backupTargetsService.replicate(backup.replication);

	expect(results).toEqual([]);
	expect(await readdir(dir)).toEqual([]);
	// The changed mtime misses the remembered inspection, so replication re-verifies the file in full once.
	expect(sourceHashCount(backup.replication.filePath) - hashesBefore).toBe(1);
});

async function failureCode(id: string): Promise<string> {
	try {
		await backupTargetsService.test(id, new AbortController().signal);
	} catch (error) {
		if (error instanceof DomainError) return error.code;
	}

	return "no_error";
}

test("replication reuses the upload's verification for retention instead of hashing the copy again", async () => {
	const backup = await createTestBackup();
	active.push(backup);
	const dir = await addTargetDir();
	configure(dir);
	await verifyAndRemember(backup.replication.filePath);
	const copiedPath = join(dir, backup.replication.fileName);

	const results = await backupTargetsService.replicate(backup.replication);

	expect(results[0]).toEqual({ id: "nas", ok: true, code: null, fileName: backup.replication.fileName });
	// Mutation caught: retention called without the verified file name hashes the uploaded copy a second time.
	expect(sourceHashCount(copiedPath)).toBe(1);
});

test("refuses to test an unknown target with a stable code", async () => {
	configure("/mnt/backups");

	expect(await failureCode("missing")).toBe("backup.target_not_found");
});

test("refuses a local target that overlaps a library root added after the target was saved", async () => {
	const dir = await addTargetDir();
	await insertLibraries(db.client(), { id: "lib-paths", name: "Library paths", type: "movies" });
	await insertLibraryPaths(db.client(), { id: "lib-path-1", libraryId: "lib-paths", stableKey: "root", path: dir });
	configure(join(dir, "backups"));

	expect(await failureCode("nas")).toBe("backup.target_invalid");
});
