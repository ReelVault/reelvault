import { afterAll, afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { backupManifestPath, inspectBackupManifest } from "@/services/admin/database/backup-manifest.utils";
import { DomainError } from "@/utils/errors/domain.errors";

import { copyTestBackup, createTestBackup, type TestBackup } from "../../../../../tests/helpers/backup-targets.fixture";
import { stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../../tests/helpers/module-mock.helper";
import type { LocalBackupTarget } from "./backup-targets.types";
import { backupManifestName } from "./backup-targets.utils";
import { applyLocalRetention, localTargetLogger, testLocal, uploadLocal } from "./local-target.adapter";

const requireModule = createRequire(import.meta.url);
const realHashBackupFile = (
	requireModule("@/services/admin/database/backup-file-hash.utils") as typeof import("@/services/admin/database/backup-file-hash.utils")
).hashBackupFile;
const hashedPaths: string[] = [];
// The hash is the expensive pass retention must not repeat; count it without changing what it computes.
mockModuleWithRealExports("@/services/admin/database/backup-file-hash.utils", {
	hashBackupFile: (path: string) => {
		hashedPaths.push(path);

		return realHashBackupFile(path);
	},
});
afterAll(() => restoreModuleMocks());

function hashCount(path: string): number {
	return hashedPaths.filter((hashed) => hashed === path).length;
}

const active: TestBackup[] = [];
const targetDirs: string[] = [];

afterEach(async () => {
	for (const backup of active.splice(0)) await backup.cleanup();
	for (const dir of targetDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function makeTarget(retentionCount = 7): Promise<LocalBackupTarget> {
	const dir = await mkdtemp(join(tmpdir(), "rv-local-target-"));
	targetDirs.push(dir);

	return { id: "nas", type: "local", enabled: true, retentionCount, dir };
}

test("copies a verified backup atomically and re-reads the manifest at the destination", async () => {
	const backup = await createTestBackup();
	active.push(backup);
	const target = await makeTarget();
	await uploadLocal(target, backup.replication);

	const copied = join(target.dir, backup.replication.fileName);
	const sourceBytes = await readFile(backup.replication.filePath);
	const copiedBytes = await readFile(copied);
	expect(copiedBytes.equals(sourceBytes)).toBe(true);
	expect(createHash("sha256").update(copiedBytes).digest("hex")).toBe(backup.replication.manifest.sha256);
	expect((await inspectBackupManifest(copied)).status).toBe("valid");
});

test("creates the target folder owner-only and hardens a world-readable copy", async () => {
	const backup = await createTestBackup();
	active.push(backup);
	const parent = await mkdtemp(join(tmpdir(), "rv-local-target-"));
	targetDirs.push(parent);
	const target: LocalBackupTarget = { id: "nas", type: "local", enabled: true, retentionCount: 7, dir: join(parent, "nested") };
	// The source mode must not decide the mode of the stored copy.
	await chmod(backup.replication.filePath, 0o644);
	await chmod(backupManifestPath(backup.replication.filePath), 0o644);

	await uploadLocal(target, backup.replication);

	expect(statSync(target.dir).mode & 0o777).toBe(0o700);
	expect(statSync(join(target.dir, backup.replication.fileName)).mode & 0o777).toBe(0o600);
	expect(statSync(join(target.dir, backupManifestName(backup.replication.fileName))).mode & 0o777).toBe(0o600);
});

test("fails the target when the copied manifest no longer describes the bytes", async () => {
	const backup = await createTestBackup();
	active.push(backup);
	const target = await makeTarget();
	const tampered = { ...backup.replication.manifest, sha256: "0".repeat(64) };
	await writeFile(backupManifestPath(backup.replication.filePath), `${JSON.stringify(tampered)}\n`);

	let code = "no_error";
	try {
		await uploadLocal(target, backup.replication);
	} catch (error) {
		if (error instanceof DomainError) code = error.code;
	}
	expect(code).toBe("backup.target_verification_failed");
});

test("retention keeps the newest verified copy even when an unverified copy outranks it", async () => {
	const backup = await createTestBackup();
	active.push(backup);
	const target = await makeTarget(1);
	const oldest = "reelvault_backup_2026-11-27_00-00-00-000.sqlite";
	const middle = "reelvault_backup_2026-11-28_00-00-00-000.sqlite";
	const newest = "reelvault_backup_2026-11-29_00-00-00-000.sqlite";
	for (const name of [oldest, middle, newest]) await copyTestBackup(backup.replication, target.dir, name);
	await rm(join(target.dir, `${newest}.manifest.json`));

	const deleted = await applyLocalRetention(target);
	const remaining = (await readdir(target.dir)).filter((name) => name.endsWith(".sqlite")).toSorted();

	expect(deleted).toEqual([oldest]);
	expect(remaining).toEqual([middle, newest]);
});

test("retention leaves another instance's copies, legacy manifests and manifestless files untouched", async () => {
	const backup = await createTestBackup();
	active.push(backup);
	const target = await makeTarget(1);
	const ownedOld = "reelvault_backup_2026-11-26_00-00-00-000.sqlite";
	const manifestless = "reelvault_backup_2026-11-27_00-00-00-000.sqlite";
	const legacy = "reelvault_backup_2026-11-28_00-00-00-000.sqlite";
	const ownedNew = "reelvault_backup_2026-11-29_00-00-00-000.sqlite";
	const foreign = "reelvault_backup_2026-11-30_00-00-00-000.sqlite";
	for (const name of [ownedOld, ownedNew, legacy, foreign]) await copyTestBackup(backup.replication, target.dir, name);
	await writeFile(join(target.dir, manifestless), await readFile(backup.replication.filePath));
	const rewrite = async (name: string, mutate: (manifest: Record<string, unknown>) => void) => {
		const manifestPath = join(target.dir, backupManifestName(name));
		const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
		mutate(manifest);
		await writeFile(manifestPath, `${JSON.stringify(manifest, null, "\t")}\n`);
	};
	await rewrite(legacy, (manifest) => {
		Reflect.deleteProperty(manifest, "instanceId");
	});
	await rewrite(foreign, (manifest) => {
		manifest.instanceId = "11111111-2222-4333-8444-555555555555";
	});

	const deleted = await applyLocalRetention(target);
	const remaining = (await readdir(target.dir)).filter((name) => name.endsWith(".sqlite")).toSorted();

	expect(deleted).toEqual([ownedOld]);
	expect(remaining).toEqual([manifestless, legacy, ownedNew, foreign].toSorted());
});

test("retention removes abandoned copy temps older than a day and keeps fresh ones", async () => {
	const backup = await createTestBackup();
	active.push(backup);
	const target = await makeTarget(1);
	const kept = "reelvault_backup_2026-11-29_00-00-00-000.sqlite";
	await copyTestBackup(backup.replication, target.dir, kept);
	const abandoned = `${kept}.11111111-2222-3333-4444-555555555555.tmp`;
	const abandonedManifest = `${kept}.manifest.json.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.tmp`;
	const fresh = `${kept}.99999999-8888-7777-6666-555555555555.tmp`;
	for (const name of [abandoned, abandonedManifest, fresh]) await writeFile(join(target.dir, name), "partial copy\n");
	const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
	await utimes(join(target.dir, abandoned), twoDaysAgo, twoDaysAgo);
	await utimes(join(target.dir, abandonedManifest), twoDaysAgo, twoDaysAgo);

	const deleted = await applyLocalRetention(target);

	expect(deleted).toEqual([]);
	expect((await readdir(target.dir)).filter((name) => name.endsWith(".tmp"))).toEqual([fresh]);
});

test("retention reuses the upload's verification instead of hashing the newest copy again", async () => {
	const backup = await createTestBackup();
	active.push(backup);
	const target = await makeTarget(1);
	const newest = backup.replication.fileName;
	await copyTestBackup(backup.replication, target.dir, newest);
	const copiedPath = join(target.dir, newest);

	const deleted = await applyLocalRetention(target, newest);

	expect(deleted).toEqual([]);
	// Mutation caught: ignoring the hint hashes the newest copy once more.
	expect(hashCount(copiedPath)).toBe(0);
});

interface RetentionParityCase {
	title: string;
	copies: string[];
	keepCount: number;
	hint: string | null;
	expectedDeleted: string[];
}

const OLDEST_BACKUP = "reelvault_backup_2026-11-27_00-00-00-000.sqlite";
const MIDDLE_BACKUP = "reelvault_backup_2026-11-28_00-00-00-000.sqlite";
const NEWEST_BACKUP = "reelvault_backup_2026-11-29_00-00-00-000.sqlite";
const ABSENT_BACKUP = "reelvault_backup_2026-11-30_00-00-00-000.sqlite";

const RETENTION_PARITY: RetentionParityCase[] = [
	{
		title: "the newest copy is the verified hint",
		copies: [OLDEST_BACKUP, MIDDLE_BACKUP, NEWEST_BACKUP],
		keepCount: 1,
		hint: NEWEST_BACKUP,
		expectedDeleted: [MIDDLE_BACKUP, OLDEST_BACKUP],
	},
	{
		title: "the hint is not the newest copy",
		copies: [OLDEST_BACKUP, MIDDLE_BACKUP, NEWEST_BACKUP],
		keepCount: 1,
		hint: MIDDLE_BACKUP,
		expectedDeleted: [MIDDLE_BACKUP, OLDEST_BACKUP],
	},
	{
		title: "the hint is missing from the listing",
		copies: [OLDEST_BACKUP, NEWEST_BACKUP],
		keepCount: 1,
		hint: ABSENT_BACKUP,
		expectedDeleted: [OLDEST_BACKUP],
	},
	{
		title: "the listing is empty",
		copies: [],
		keepCount: 1,
		hint: NEWEST_BACKUP,
		expectedDeleted: [],
	},
	{
		title: "several copies fit the keep count",
		copies: [OLDEST_BACKUP, MIDDLE_BACKUP, NEWEST_BACKUP],
		keepCount: 2,
		hint: NEWEST_BACKUP,
		expectedDeleted: [OLDEST_BACKUP],
	},
];

for (const parityCase of RETENTION_PARITY) {
	test(`retention keeps the same copies with and without the verified hint: ${parityCase.title}`, async () => {
		const backup = await createTestBackup();
		active.push(backup);
		const hintedTarget = await makeTarget(parityCase.keepCount);
		const plainTarget = await makeTarget(parityCase.keepCount);
		for (const target of [hintedTarget, plainTarget]) {
			for (const name of parityCase.copies) await copyTestBackup(backup.replication, target.dir, name);
		}

		expect(await applyLocalRetention(hintedTarget, parityCase.hint)).toEqual(parityCase.expectedDeleted);
		expect(await applyLocalRetention(plainTarget)).toEqual(parityCase.expectedDeleted);
	});
}

test("preserves an existing operator-created folder mode and logs a warning when it is not owner-only", async () => {
	const backup = await createTestBackup();
	active.push(backup);
	const parent = await mkdtemp(join(tmpdir(), "rv-local-target-"));
	targetDirs.push(parent);
	const target: LocalBackupTarget = { id: "nas", type: "local", enabled: true, retentionCount: 7, dir: join(parent, "shared") };
	await mkdir(target.dir, { mode: 0o755 });
	await chmod(target.dir, 0o755);
	const warnings: unknown[][] = [];
	const stub = stubMethod(localTargetLogger, "warn", (...args: never[]) => {
		warnings.push(args);
	});
	try {
		await uploadLocal(target, backup.replication);
	} finally {
		stub.restore();
	}

	expect(statSync(target.dir).mode & 0o777).toBe(0o755);
	expect(warnings).toContainEqual([
		"Local backup target directory is not owner-only; leaving its mode unchanged",
		{ targetId: "nas", dir: target.dir, mode: "755" },
	]);
});

test("rejects an existing regular file as a local backup target", async () => {
	const parent = await mkdtemp(join(tmpdir(), "rv-local-target-file-"));
	targetDirs.push(parent);
	const filePath = join(parent, "not-a-directory");
	await writeFile(filePath, "plain file");
	const target: LocalBackupTarget = { id: "nas", type: "local", enabled: true, retentionCount: 7, dir: filePath };

	let code = "no_error";
	try {
		await testLocal(target);
	} catch (error) {
		if (error instanceof DomainError) code = error.code;
	}
	expect(code).toBe("backup.target_invalid");
});

test("rejects a symlinked local backup target directory", async () => {
	const parent = await mkdtemp(join(tmpdir(), "rv-local-target-link-"));
	targetDirs.push(parent);
	const realDir = join(parent, "real");
	const linkPath = join(parent, "link");
	await mkdir(realDir);
	await symlink(realDir, linkPath);
	const target: LocalBackupTarget = { id: "nas", type: "local", enabled: true, retentionCount: 7, dir: linkPath };

	let code = "no_error";
	try {
		await testLocal(target);
	} catch (error) {
		if (error instanceof DomainError) code = error.code;
	}
	expect(code).toBe("backup.target_invalid");
});
