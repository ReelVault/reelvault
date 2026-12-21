import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { databaseBackupService } from "./database-backup.service";
import { databaseMaintenanceService } from "./database-maintenance.service";

const stubs: Array<{ restore(): void }> = [];

beforeEach(() => {
	databaseMaintenanceService.invalidateIntegrityCache();
	setSystemTime();
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	setSystemTime();
	databaseMaintenanceService.invalidateIntegrityCache();
});

describe("databaseMaintenanceService.checkIntegrity", () => {
	test("reports ok when the real quick check answers with the single healthy row", async () => {
		expect(await databaseMaintenanceService.checkIntegrity()).toEqual({ ok: true, messages: ["ok"] });
	});

	test("lists every problem SQLite reports and does not call the database healthy", async () => {
		// A live database cannot be corrupted on purpose, so the quick check output is stubbed here.
		stubs.push(stubMethod(databaseMaintenanceRepository, "quickCheck", () => ["page 7 is never used", "freelist corrupt"]));

		expect(await databaseMaintenanceService.checkIntegrity()).toEqual({
			ok: false,
			messages: ["page 7 is never used", "freelist corrupt"],
		});
	});

	test("runs one quick check for back-to-back admin polls and reports when the result was produced", async () => {
		const now = Date.parse("2026-01-01T12:00:00.000Z");
		setSystemTime(new Date(now));
		let checks = 0;
		stubs.push(
			stubMethod(databaseMaintenanceRepository, "quickCheck", () => {
				checks++;

				return Promise.resolve(["ok"]);
			}),
		);

		const first = await databaseMaintenanceService.integrityWithFreshness();
		const second = await databaseMaintenanceService.integrityWithFreshness();

		expect(checks).toBe(1);
		expect(first.checkedAt).toBe("2026-01-01T12:00:00.000Z");
		expect(second.checkedAt).toBe(first.checkedAt);
		expect(first.stale).toBe(false);
		expect(second.stale).toBe(false);
		expect(second.value).toEqual({ ok: true, messages: ["ok"] });
	});

	test("serves a stale result once the TTL passes and refreshes it in the background", async () => {
		const now = Date.parse("2026-01-01T12:00:00.000Z");
		setSystemTime(new Date(now));
		let releaseRefresh: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			releaseRefresh = resolve;
		});
		let checks = 0;
		stubs.push(
			stubMethod(databaseMaintenanceRepository, "quickCheck", async () => {
				checks++;

				return checks === 1 ? ["ok"] : await gate.then(() => ["ok"]);
			}),
		);

		const fresh = await databaseMaintenanceService.integrityWithFreshness();
		setSystemTime(new Date(now + 60_001));
		const stale = await databaseMaintenanceService.integrityWithFreshness();
		const refresh = databaseMaintenanceService.peekIntegrityRefresh();

		// The response is the old result even though the replacement check is still gated.
		expect(stale.stale).toBe(true);
		expect(stale.checkedAt).toBe(fresh.checkedAt);
		expect(stale.value).toEqual(fresh.value);
		if (!refresh) throw new Error("Expected a background integrity refresh");

		releaseRefresh?.();
		await refresh;
		expect(checks).toBe(2);
		const refreshed = await databaseMaintenanceService.integrityWithFreshness();
		expect(refreshed.stale).toBe(false);
		expect(refreshed.checkedAt).toBe("2026-01-01T12:01:00.001Z");
	});

	test("a restore invalidation makes the next poll run a fresh check", async () => {
		const now = Date.parse("2026-01-01T12:00:00.000Z");
		setSystemTime(new Date(now));
		let checks = 0;
		stubs.push(
			stubMethod(databaseMaintenanceRepository, "quickCheck", () => {
				checks++;

				return Promise.resolve(["ok"]);
			}),
		);

		await databaseMaintenanceService.checkIntegrity();
		databaseMaintenanceService.invalidateIntegrityCache();
		setSystemTime(new Date(now + 1_000));
		const after = await databaseMaintenanceService.integrityWithFreshness();

		expect(checks).toBe(2);
		expect(after.checkedAt).toBe("2026-01-01T12:00:01.000Z");
	});
});

describe("databaseBackupService.findBackupFile", () => {
	test("refuses names that could leave the backups folder or are not backups", async () => {
		await expect(databaseBackupService.findBackupFile("../reelvault.sqlite")).rejects.toMatchObject({
			code: "admin.invalid_backup_name",
		});
		await expect(databaseBackupService.findBackupFile("nested/backup.sqlite")).rejects.toMatchObject({
			code: "admin.invalid_backup_name",
		});
		await expect(databaseBackupService.findBackupFile("notes.txt")).rejects.toMatchObject({ code: "admin.invalid_backup_name" });
	});
});
