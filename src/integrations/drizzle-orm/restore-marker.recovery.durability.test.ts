import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";

const DB_FILE_NAME = "reelvault.sqlite";
const root = mkdtempSync(join(tmpdir(), "rv-restore-durability-"));
const dbPath = join(root, DB_FILE_NAME);
const markerPath = join(root, "database-restore.marker.json");
const fsyncs: Array<{ path: string; markerAtCall: Record<string, unknown> }> = [];
// Captured before the mock: the override records the options and still writes through the real primitive.
const realWriteFileAtomic = (await import("@/utils/filesystem/file.utils")).writeFileAtomic;
const markerWrites: Array<{ options: Parameters<typeof realWriteFileAtomic>[2] }> = [];
const recordMarkerWrite: typeof realWriteFileAtomic = async (path, content, options) => {
	markerWrites.push({ options });
	await realWriteFileAtomic(path, content, options);
};

mockModuleWithRealExports("@/utils/filesystem/file.utils", {
	fsyncFile: async (path: string) => {
		fsyncs.push({ path, markerAtCall: JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown> });
	},
	writeFileAtomic: recordMarkerWrite,
});

const { recoverRequestedRestoreRevert } = await import("./restore-marker.recovery");

afterAll(() => {
	restoreModuleMocks();
	rmSync(root, { recursive: true, force: true });
});

test("syncs the reverted database before the marker records the terminal state", async () => {
	const backupPath = join(root, "pre-restore.sqlite");
	const backup = new Database(backupPath);
	backup.run("CREATE TABLE safety (marker TEXT NOT NULL)");
	backup.run("INSERT INTO safety VALUES ('pre-restore')");
	backup.close();
	await Bun.write(dbPath, "broken-restored-bytes");
	await Bun.write(
		markerPath,
		`${JSON.stringify({ path: dbPath, outcome: "failed", preRestoreBackupPath: backupPath, revertRequested: true })}\n`,
	);

	expect(await recoverRequestedRestoreRevert(root, DB_FILE_NAME)).toBe(true);
	// The copied bytes are on disk before the marker can claim the revert is terminal.
	expect(fsyncs.map((call) => call.path)).toEqual([dbPath]);
	const markerAtFsync = fsyncs[0]?.markerAtCall ?? {};
	expect(markerAtFsync).toMatchObject({ revertRequested: true });
	expect(markerAtFsync.reverted).toBeUndefined();
	// The terminal marker itself is written durably, not with a plain rename.
	expect(markerWrites.map((write) => write.options)).toEqual([{ durable: true, chmod: 0o600 }]);
	expect(JSON.parse(await readFile(markerPath, "utf8"))).toMatchObject({ reverted: true });
});
