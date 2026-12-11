import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseBackupService } from "@/services/admin/database/database-backup.service";
import { DomainError } from "@/utils/errors/domain.errors";
import { createTestBackup, type TestBackup } from "../../../../../tests/helpers/backup-targets.fixture";
import { stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../../tests/helpers/module-mock.helper";
import { backupTargetsService } from "./backup-targets.service";
import { BACKUP_TARGETS_SETTING_KEY } from "./backup-targets.validator";

mockModuleWithRealExports("@/services/admin/database/backup-targets/sftp-target.adapter", {
	uploadSftp: () => {
		throw new DomainError("internal", "SFTP tools are not installed", { code: "backup.target_unsupported" });
	},
	applySftpRetention: () => Promise.resolve([]),
	testSftp: () => Promise.resolve(),
});
afterAll(() => restoreModuleMocks());

const active: TestBackup[] = [];
const targetDirs: string[] = [];
const stubs: Array<{ restore(): void }> = [];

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

test("lists configured targets with redacted secrets and empty status", () => {
	systemSettingsStore.setRuntimeValue(
		BACKUP_TARGETS_SETTING_KEY,
		JSON.stringify([
			{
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
			},
		]),
	);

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
	const copied = await readFile(join(dir, backup.replication.fileName));
	expect(copied.equals(await readFile(backup.replication.filePath))).toBe(true);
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
	const copied = await readFile(join(dir, backup.replication.fileName));
	expect(copied.equals(await readFile(backup.replication.filePath))).toBe(true);
});

async function failureCode(id: string): Promise<string> {
	try {
		await backupTargetsService.test(id, new AbortController().signal);
	} catch (error) {
		if (error instanceof DomainError) return error.code;
	}

	return "no_error";
}

test("refuses to test an unknown target with a stable code", async () => {
	configure("/mnt/backups");

	expect(await failureCode("missing")).toBe("backup.target_not_found");
});
