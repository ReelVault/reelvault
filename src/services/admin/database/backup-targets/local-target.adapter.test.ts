import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupManifestPath, inspectBackupManifest } from "@/services/admin/database/backup-manifest.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { copyTestBackup, createTestBackup, type TestBackup } from "../../../../../tests/helpers/backup-targets.fixture";
import type { LocalBackupTarget } from "./backup-targets.types";
import { applyLocalRetention, uploadLocal } from "./local-target.adapter";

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
