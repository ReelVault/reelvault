import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { removeTreeSync } from "@/utils/directory.utils";
import { databaseMaintenanceRepository } from "./database-maintenance.repository";

let tempDir: string;

beforeAll(() => databaseFactory.migrate());

beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "rv-backup-check-"));
});

afterEach(() => {
	removeTreeSync(tempDir);
});

test("checks an uploaded backup off the main thread so the event loop keeps ticking", async () => {
	const path = join(tempDir, "corrupt.sqlite");
	writeFileSync(path, Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(256 * 1024, 0x7f)]));
	let eventLoopRan = false;
	setTimeout(() => {
		eventLoopRan = true;
	}, 0);

	const healthy = await databaseMaintenanceRepository.verifyBackupFile(path);

	expect(healthy).toBe(false);
	expect(eventLoopRan).toBe(true);
});

test("accepts a real backup whose quick check and migration journal pass in the child", async () => {
	const path = join(tempDir, "backup.sqlite");
	await databaseFactory.backup(path);

	expect(await databaseMaintenanceRepository.verifyBackupFile(path)).toBe(true);
});
