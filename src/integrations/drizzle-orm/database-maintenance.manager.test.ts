import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIB } from "@/utils/bytes/bytes.utils";
import { DatabaseFactory } from "./database.factory";
import { databaseCheckTimeoutMs, minimumBackupFreeBytes } from "./database-maintenance.manager";

test("gives a large backup verification more time per MiB than a small one", () => {
	expect(databaseCheckTimeoutMs(0)).toBe(60_000);
	expect(databaseCheckTimeoutMs(10 * MIB)).toBe(62_500);
	expect(databaseCheckTimeoutMs(101 * MIB)).toBe(60_000 + 101 * 250);
});

test("a failed backup leaves a pre-existing target file untouched", async () => {
	const dir = mkdtempSync(join(tmpdir(), "rv-backup-existing-target-"));
	const existingTarget = join(dir, "existing.sqlite");
	writeFileSync(existingTarget, "existing-backup-bytes");
	const factory = new DatabaseFactory(join(dir, "live.sqlite"));
	try {
		await expect(factory.backup(existingTarget)).rejects.toMatchObject({ code: "database.backup_failed" });
		expect(readFileSync(existingTarget, "utf8")).toBe("existing-backup-bytes");
	} finally {
		factory.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("backs up into a target whose path contains a quote", async () => {
	const dir = mkdtempSync(join(tmpdir(), "rv-backup-quoted-target-"));
	const target = join(dir, "it's a backup.sqlite");
	const factory = new DatabaseFactory(join(dir, "live.sqlite"));
	try {
		await factory.backup(target);
		expect(readFileSync(target).subarray(0, 15).toString()).toBe("SQLite format 3");
	} finally {
		factory.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("requires the copied database bytes plus a ten percent or 16 MiB margin", () => {
	expect(minimumBackupFreeBytes(0)).toBe(16 * MIB);
	expect(minimumBackupFreeBytes(100 * MIB)).toBe(116 * MIB);
	expect(minimumBackupFreeBytes(200 * MIB)).toBe(220 * MIB);
	expect(minimumBackupFreeBytes(1000)).toBe(16 * MIB + 1000);
});

test("refuses a backup the target volume cannot hold, before VACUUM INTO writes anything", async () => {
	const dir = mkdtempSync(join(tmpdir(), "rv-backup-no-space-"));
	const target = join(dir, "backup.sqlite");
	const factory = new DatabaseFactory(join(dir, "live.sqlite"), { readFreeBytes: () => Promise.resolve(0) });
	try {
		await expect(factory.backup(target)).rejects.toMatchObject({
			code: "database.backup_failed",
			params: { reason: "insufficient_disk_space" },
		});
		expect(existsSync(target)).toBe(false);
	} finally {
		factory.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});
