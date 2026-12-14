import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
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
