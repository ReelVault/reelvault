import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MIB } from "@/utils/bytes/bytes.utils";

import {
	backupFreeSpaceRequirement,
	databaseCheckTimeoutMs,
	type MaintenanceWorker,
	migrationWalHeadroomBytes,
	minimumBackupFreeBytes,
} from "./database-maintenance.manager";
import type { MaintenanceReply } from "./database-maintenance.worker";
import { DatabaseFactory } from "./database.factory";

/**
 * The manager's worker slice without a thread: the test decides when it
 * answers or fails, and `terminated` records the manager's cleanup so a leaked
 * worker is visible.
 */
class StubMaintenanceWorker implements MaintenanceWorker {
	terminated = false;
	private messageListener: ((event: MessageEvent<MaintenanceReply>) => void) | undefined;
	private errorListener: ((event: ErrorEvent) => void) | undefined;

	/** Nothing arrives on its own; the test drives the reply. */
	postMessage(): void {
		// Replies are delivered by answer()/fail() from the test body.
	}

	answer(reply: MaintenanceReply): void {
		this.messageListener?.(new MessageEvent("message", { data: reply }));
	}

	fail(message: string): void {
		this.errorListener?.(new ErrorEvent("error", { message }));
	}

	terminate(): void {
		this.terminated = true;
	}

	addEventListener(type: "message", listener: (event: MessageEvent<MaintenanceReply>) => void): void;
	addEventListener(type: "error", listener: (event: ErrorEvent) => void): void;
	addEventListener(
		type: "message" | "error",
		listener: ((event: MessageEvent<MaintenanceReply>) => void) | ((event: ErrorEvent) => void),
	): void {
		if (type === "message") {
			this.messageListener = listener as (event: MessageEvent<MaintenanceReply>) => void;
		} else {
			this.errorListener = listener as (event: ErrorEvent) => void;
		}
	}
}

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
	expect(minimumBackupFreeBytes(100 * MIB, 50 * MIB)).toBe(166 * MIB);
});

test("reserves one WAL frame per database page for a pending migration", () => {
	expect(migrationWalHeadroomBytes(0)).toBe(0);
	expect(migrationWalHeadroomBytes(4096)).toBe(4120);
	// A WAL frame is one page plus its header, whatever the database page size.
	expect(migrationWalHeadroomBytes(8192, 8192)).toBe(8216);
	// 1 GiB = 262,144 pages of 4 KiB, each plus its 24-byte frame header.
	expect(migrationWalHeadroomBytes(1024 * MIB)).toBe(262_144 * 4120);
});

test("refuses a migration backup when the volume holds the snapshot but not the migration WAL", async () => {
	const dir = mkdtempSync(join(tmpdir(), "rv-backup-wal-headroom-"));
	const livePath = join(dir, "live.sqlite");
	let freeBytes = 0;
	const factory = new DatabaseFactory(livePath, { readFreeBytes: () => Promise.resolve(freeBytes) });
	try {
		factory.sqlite.run("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL)");
		factory.sqlite.run("PRAGMA wal_checkpoint(TRUNCATE)");
		const sourceBytes = statSync(livePath).size;
		freeBytes = minimumBackupFreeBytes(sourceBytes);

		// The snapshot itself fits...
		await factory.backup(join(dir, "plain.sqlite"));
		// ...but a schema migration runs right after it and needs its WAL headroom.
		await expect(factory.backup(join(dir, "migration.sqlite"), { migrationPending: true })).rejects.toMatchObject({
			code: "database.backup_failed",
			params: { reason: "insufficient_disk_space" },
		});
		expect(existsSync(join(dir, "migration.sqlite"))).toBe(false);
	} finally {
		factory.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("checks the migration WAL on the database volume only when it is a separate volume", () => {
	const wal = migrationWalHeadroomBytes(100 * MIB);

	// Snapshot and WAL share one volume: both must fit there.
	expect(backupFreeSpaceRequirement(100 * MIB, true, true)).toEqual({ targetBytes: 116 * MIB + wal, databaseBytes: 0 });
	// Separate volumes: the snapshot on the backup volume, the WAL on the database volume.
	expect(backupFreeSpaceRequirement(100 * MIB, true, false)).toEqual({ targetBytes: 116 * MIB, databaseBytes: wal });
	// No pending migration: no WAL reserve at all.
	expect(backupFreeSpaceRequirement(100 * MIB, false, false)).toEqual({ targetBytes: 116 * MIB, databaseBytes: 0 });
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

test("returns the live quick check through the maintenance worker", async () => {
	const dir = mkdtempSync(join(tmpdir(), "rv-quick-check-"));
	const factory = new DatabaseFactory(join(dir, "live.sqlite"));
	try {
		expect(await factory.quickCheck()).toEqual(["ok"]);
	} finally {
		factory.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("requires the migration journal only when the caller asks for it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "rv-verify-journal-"));
	const target = join(dir, "backup.sqlite");
	const factory = new DatabaseFactory(join(dir, "live.sqlite"));
	try {
		await factory.backup(target);

		// A fresh database has no migration journal: the default verification refuses it,
		// the migration-safety caller (which only needs readable bytes) accepts it.
		expect(await factory.verifyBackup(target)).toBe(false);
		expect(await factory.verifyBackup(target, { requireMigrationsJournal: false })).toBe(true);
	} finally {
		factory.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("rejects a file that is not a database instead of trusting its size", async () => {
	const dir = mkdtempSync(join(tmpdir(), "rv-verify-garbage-"));
	const target = join(dir, "garbage.sqlite");
	writeFileSync(target, "not a sqlite database");
	const factory = new DatabaseFactory(join(dir, "live.sqlite"));
	try {
		expect(await factory.verifyBackup(target, { requireMigrationsJournal: false })).toBe(false);
	} finally {
		factory.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("takes the live quick check from the maintenance worker and terminates it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "rv-worker-dispatch-"));
	const worker = new StubMaintenanceWorker();
	const factory = new DatabaseFactory(join(dir, "live.sqlite"), { createMaintenanceWorker: () => worker });
	try {
		const pending = factory.quickCheck();
		// The sentinel can only come from the worker: a child process would answer
		// SQLite's real quick check (["ok"]) instead.
		worker.answer({ ok: true, messages: ["answered by the worker"], migrationsJournal: null });

		expect(await pending).toEqual(["answered by the worker"]);
		expect(worker.terminated).toBe(true);
	} finally {
		factory.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("reports a failed maintenance worker as an integrity-check failure", async () => {
	const dir = mkdtempSync(join(tmpdir(), "rv-worker-error-"));
	const worker = new StubMaintenanceWorker();
	const factory = new DatabaseFactory(join(dir, "live.sqlite"), { createMaintenanceWorker: () => worker });
	try {
		const pending = factory.quickCheck();
		worker.fail("worker exploded");

		await expect(pending).rejects.toMatchObject({ code: "database.integrity_check_failed" });
		expect(worker.terminated).toBe(true);
	} finally {
		factory.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("gives up on a silent maintenance worker after the timeout and terminates it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "rv-worker-timeout-"));
	const worker = new StubMaintenanceWorker();
	const factory = new DatabaseFactory(join(dir, "live.sqlite"), { createMaintenanceWorker: () => worker });
	try {
		await expect(factory.quickCheck(20)).rejects.toMatchObject({ code: "database.integrity_check_failed" });
		expect(worker.terminated).toBe(true);
	} finally {
		factory.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});
