import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MIB } from "@/utils/bytes/bytes.utils";

import { databaseCheckTimeoutMs, type MaintenanceWorker, minimumBackupFreeBytes } from "./database-maintenance.manager";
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
