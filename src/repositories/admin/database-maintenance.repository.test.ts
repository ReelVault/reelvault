import { afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { databaseMaintenanceRepository } from "./database-maintenance.repository";

let tempDir: string;

beforeAll(() => databaseFactory.migrate());

beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "rv-backup-check-"));
});

afterEach(() => {
	removeTreeSync(tempDir);
});

test("runs the uploaded backup check in a child process", async () => {
	const path = join(tempDir, "corrupt.sqlite");
	writeFileSync(path, Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(256 * 1024, 0x7f)]));
	const spawn = spyOn(Bun, "spawn");
	try {
		const healthy = await databaseMaintenanceRepository.verifyBackupFile(path);

		expect(healthy).toBe(false);
		expect(spawn.mock.calls.length).toBe(1);
	} finally {
		spawn.mockRestore();
	}
});

test("accepts a real backup whose quick check and migration journal pass in the child", async () => {
	const path = join(tempDir, "backup.sqlite");
	await databaseFactory.backup(path);

	expect(await databaseMaintenanceRepository.verifyBackupFile(path)).toBe(true);
});
