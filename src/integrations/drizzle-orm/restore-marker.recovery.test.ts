import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { readFile, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	recoverPendingRestoreSwap,
	recoverRequestedRestoreRevert,
	requestRevertOnOpenFailure,
	RESTORE_MARKER_FILE_NAME,
} from "./restore-marker.recovery";

const DB_FILE_NAME = "reelvault.sqlite";
const STAGED_BYTES = "staged-database-bytes";
/** SHA-256 of {@link STAGED_BYTES}, settled outside the code under test. */
const STAGED_SHA256 = "37d9144b5358bab277881e56c7e265edcf12ba250351140a8db56cc0b16297a5";

interface Layout {
	root: string;
	dbPath: string;
	markerPath: string;
}

function makeLayout(): Layout {
	const root = mkdtempSync(join(tmpdir(), "rv-restore-recovery-"));

	return { root, dbPath: join(root, DB_FILE_NAME), markerPath: join(root, RESTORE_MARKER_FILE_NAME) };
}

async function writeMarker(layout: Layout, marker: Record<string, unknown>): Promise<void> {
	await writeFile(layout.markerPath, `${JSON.stringify({ path: layout.dbPath, ...marker })}\n`);
}

function cleanup(layout: Layout): void {
	rmSync(layout.root, { recursive: true, force: true });
}

test("completes a pending swap whose staged copy matches the marker hash", async () => {
	const layout = makeLayout();
	try {
		await writeFile(layout.dbPath, "live-database-bytes");
		await writeFile(`${layout.dbPath}-wal`, "old-wal");
		await writeFile(`${layout.dbPath}.restore`, STAGED_BYTES);
		await writeMarker(layout, { outcome: "pending", restoredSha256: STAGED_SHA256 });

		const swapped = await recoverPendingRestoreSwap(layout.root, DB_FILE_NAME);

		expect(swapped).toBe(true);
		expect(await readFile(layout.dbPath, "utf8")).toBe(STAGED_BYTES);
		expect(existsSync(`${layout.dbPath}.restore`)).toBe(false);
		expect(existsSync(`${layout.dbPath}-wal`)).toBe(false);
	} finally {
		cleanup(layout);
	}
});

test("keeps the live database when the staged copy does not match the marker hash", async () => {
	const layout = makeLayout();
	try {
		await writeFile(layout.dbPath, "live-database-bytes");
		await writeFile(`${layout.dbPath}.restore`, STAGED_BYTES);
		await writeMarker(layout, { outcome: "pending", restoredSha256: "f".repeat(64) });

		const swapped = await recoverPendingRestoreSwap(layout.root, DB_FILE_NAME);

		expect(swapped).toBe(false);
		expect(await readFile(layout.dbPath, "utf8")).toBe("live-database-bytes");
		expect(existsSync(`${layout.dbPath}.restore`)).toBe(true);
	} finally {
		cleanup(layout);
	}
});

test("ignores a marker whose swap already has a verdict", async () => {
	const layout = makeLayout();
	try {
		await writeFile(layout.dbPath, "live-database-bytes");
		await writeFile(`${layout.dbPath}.restore`, STAGED_BYTES);
		await writeMarker(layout, { outcome: "completed", restoredSha256: STAGED_SHA256 });

		const swapped = await recoverPendingRestoreSwap(layout.root, DB_FILE_NAME);

		expect(swapped).toBe(false);
		expect(await readFile(layout.dbPath, "utf8")).toBe("live-database-bytes");
	} finally {
		cleanup(layout);
	}
});

test("ignores a pending marker that names a different database path", async () => {
	const layout = makeLayout();
	try {
		await writeFile(layout.dbPath, "live-database-bytes");
		await writeFile(`${layout.dbPath}.restore`, STAGED_BYTES);
		await writeMarker(layout, { outcome: "pending", restoredSha256: STAGED_SHA256, path: join(layout.root, "other.sqlite") });

		const swapped = await recoverPendingRestoreSwap(layout.root, DB_FILE_NAME);

		expect(swapped).toBe(false);
		expect(await readFile(layout.dbPath, "utf8")).toBe("live-database-bytes");
	} finally {
		cleanup(layout);
	}
});

test("refuses to swap a legacy marker that carries no staged hash", async () => {
	const layout = makeLayout();
	try {
		await writeFile(layout.dbPath, "live-database-bytes");
		await writeFile(`${layout.dbPath}.restore`, STAGED_BYTES);
		await writeMarker(layout, { outcome: "pending" });

		const swapped = await recoverPendingRestoreSwap(layout.root, DB_FILE_NAME);

		expect(swapped).toBe(false);
		expect(await readFile(layout.dbPath, "utf8")).toBe("live-database-bytes");
		expect(existsSync(`${layout.dbPath}.restore`)).toBe(true);
	} finally {
		cleanup(layout);
	}
});

test("leaves a pending marker without a staged copy for the boot report", async () => {
	const layout = makeLayout();
	try {
		await writeFile(layout.dbPath, "live-database-bytes");
		await writeMarker(layout, { outcome: "pending", restoredSha256: STAGED_SHA256 });

		const swapped = await recoverPendingRestoreSwap(layout.root, DB_FILE_NAME);

		expect(swapped).toBe(false);
		expect(existsSync(layout.markerPath)).toBe(true);
	} finally {
		cleanup(layout);
	}
});

/** The safety copy the restore service took before swapping the restored database in: a real database file. */
async function writeSafetyCopy(path: string, marker: string): Promise<void> {
	await Bun.write(path, "");
	const db = new Database(path);
	try {
		db.run("CREATE TABLE safety (marker TEXT NOT NULL)");
		db.run("INSERT INTO safety (marker) VALUES (?)", [marker]);
	} finally {
		db.close();
	}
}

async function writeRevertLayout(layout: Layout): Promise<string> {
	const backupPath = join(layout.root, "backups", "pre-restore.sqlite");
	await writeSafetyCopy(backupPath, "pre-restore");
	await writeFile(layout.dbPath, "broken-restored-bytes");
	await writeMarker(layout, {
		outcome: "failed",
		preRestoreBackup: "pre-restore.sqlite",
		preRestoreBackupPath: backupPath,
		revertRequested: true,
	});

	return backupPath;
}

test("swaps the pre-restore backup back once and keeps the failed restored copy", async () => {
	const layout = makeLayout();
	try {
		const backupPath = await writeRevertLayout(layout);

		const reverted = await recoverRequestedRestoreRevert(layout.root, DB_FILE_NAME);

		expect(reverted).toBe(true);
		expect(await readFile(layout.dbPath)).toEqual(await readFile(backupPath));
		expect(await readFile(`${layout.dbPath}.restore-failed`, "utf8")).toBe("broken-restored-bytes");
		expect(JSON.parse(await readFile(layout.markerPath, "utf8"))).toMatchObject({
			outcome: "failed",
			revertRequested: false,
			reverted: true,
		});
		// The loop guard: a second boot never reverts again.
		expect(await recoverRequestedRestoreRevert(layout.root, DB_FILE_NAME)).toBe(false);
		expect(await readFile(layout.dbPath)).toEqual(await readFile(backupPath));
	} finally {
		cleanup(layout);
	}
});

test("a database torn after the reverted marker is never re-reverted", async () => {
	const layout = makeLayout();
	try {
		await writeRevertLayout(layout);
		expect(await recoverRequestedRestoreRevert(layout.root, DB_FILE_NAME)).toBe(true);
		// The power-loss shape the durable write order rules out: the marker landed, the bytes did not.
		await truncate(layout.dbPath, 0);

		expect(await recoverRequestedRestoreRevert(layout.root, DB_FILE_NAME)).toBe(false);
		expect(await requestRevertOnOpenFailure(layout.root, DB_FILE_NAME)).toBe(false);
		expect(JSON.parse(await readFile(layout.markerPath, "utf8"))).toMatchObject({ reverted: true });
		expect((await readFile(layout.dbPath)).length).toBe(0);
	} finally {
		cleanup(layout);
	}
});

test("refuses to install a pre-restore copy that fails SQLite's quick check", async () => {
	const layout = makeLayout();
	try {
		const backupPath = join(layout.root, "backups", "pre-restore.sqlite");
		await Bun.write(backupPath, "not a sqlite database");
		await writeFile(layout.dbPath, "broken-restored-bytes");
		await writeMarker(layout, {
			outcome: "failed",
			preRestoreBackup: "pre-restore.sqlite",
			preRestoreBackupPath: backupPath,
			revertRequested: true,
		});

		const reverted = await recoverRequestedRestoreRevert(layout.root, DB_FILE_NAME);

		expect(reverted).toBe(false);
		expect(await readFile(layout.dbPath, "utf8")).toBe("broken-restored-bytes");
		expect(existsSync(`${layout.dbPath}.restore-failed`)).toBe(false);
		// Terminal: the refusal is recorded, the failed restore stays reported.
		expect(JSON.parse(await readFile(layout.markerPath, "utf8"))).toEqual({
			path: layout.dbPath,
			outcome: "failed",
			preRestoreBackup: "pre-restore.sqlite",
			preRestoreBackupPath: backupPath,
			revertRequested: false,
			revertFailed: true,
		});
		// A boot on the still-broken database never re-arms the revert.
		expect(await requestRevertOnOpenFailure(layout.root, DB_FILE_NAME)).toBe(false);
		expect(JSON.parse(await readFile(layout.markerPath, "utf8"))).toMatchObject({ revertRequested: false, revertFailed: true });
	} finally {
		cleanup(layout);
	}
});

test("never retries a revert whose safety copy was already refused", async () => {
	const layout = makeLayout();
	try {
		const backupPath = join(layout.root, "backups", "pre-restore.sqlite");
		await writeSafetyCopy(backupPath, "pre-restore");
		await writeFile(layout.dbPath, "broken-restored-bytes");
		// Even a now-valid copy is not retried after a refusal: the flag is terminal.
		await writeMarker(layout, {
			outcome: "failed",
			preRestoreBackupPath: backupPath,
			revertRequested: true,
			revertFailed: true,
		});

		expect(await recoverRequestedRestoreRevert(layout.root, DB_FILE_NAME)).toBe(false);
		expect(await readFile(layout.dbPath, "utf8")).toBe("broken-restored-bytes");
	} finally {
		cleanup(layout);
	}
});

test("drops the revert request when its backup is missing instead of retrying every boot", async () => {
	const layout = makeLayout();
	try {
		await writeFile(layout.dbPath, "broken-restored-bytes");
		await writeMarker(layout, { outcome: "failed", preRestoreBackupPath: join(layout.root, "gone.sqlite"), revertRequested: true });

		const reverted = await recoverRequestedRestoreRevert(layout.root, DB_FILE_NAME);

		expect(reverted).toBe(false);
		expect(await readFile(layout.dbPath, "utf8")).toBe("broken-restored-bytes");
		expect(existsSync(layout.markerPath)).toBe(false);
	} finally {
		cleanup(layout);
	}
});

test("refuses a revert marker that names a different database path", async () => {
	const layout = makeLayout();
	try {
		const backupPath = await writeRevertLayout(layout);
		await writeMarker(layout, {
			outcome: "failed",
			preRestoreBackupPath: backupPath,
			revertRequested: true,
			path: join(layout.root, "other.sqlite"),
		});

		const reverted = await recoverRequestedRestoreRevert(layout.root, DB_FILE_NAME);

		expect(reverted).toBe(false);
		expect(await readFile(layout.dbPath, "utf8")).toBe("broken-restored-bytes");
		expect(existsSync(layout.markerPath)).toBe(true);
	} finally {
		cleanup(layout);
	}
});

test("ignores a marker that carries no revert request", async () => {
	const layout = makeLayout();
	try {
		await writeFile(layout.dbPath, "live-database-bytes");
		await writeMarker(layout, { outcome: "failed", preRestoreBackupPath: join(layout.root, "pre.sqlite") });

		expect(await recoverRequestedRestoreRevert(layout.root, DB_FILE_NAME)).toBe(false);
		expect(await readFile(layout.dbPath, "utf8")).toBe("live-database-bytes");
		expect(existsSync(layout.markerPath)).toBe(true);
	} finally {
		cleanup(layout);
	}
});

test("an unopenable restored database leaves a revert request the next boot fulfills", async () => {
	const layout = makeLayout();
	try {
		const backupPath = join(layout.root, "backups", "pre-restore.sqlite");
		await writeSafetyCopy(backupPath, "pre-restore");
		await writeFile(layout.dbPath, "unopenable-restored-bytes");
		await writeMarker(layout, {
			outcome: "failed",
			preRestoreBackup: "pre-restore.sqlite",
			preRestoreBackupPath: backupPath,
		});

		// The open failure writes the request...
		expect(await requestRevertOnOpenFailure(layout.root, DB_FILE_NAME)).toBe(true);
		expect(JSON.parse(await readFile(layout.markerPath, "utf8"))).toMatchObject({ revertRequested: true });
		// ...and the next boot swaps the safety copy back before opening the database.
		expect(await recoverRequestedRestoreRevert(layout.root, DB_FILE_NAME)).toBe(true);
		expect(await readFile(layout.dbPath)).toEqual(await readFile(backupPath));
		// A failure after the revert never requests a second one.
		expect(await requestRevertOnOpenFailure(layout.root, DB_FILE_NAME)).toBe(false);
	} finally {
		cleanup(layout);
	}
});

test("no revert is requested on an open failure without a pre-restore backup path", async () => {
	const layout = makeLayout();
	try {
		await writeFile(layout.dbPath, "unopenable-restored-bytes");
		await writeMarker(layout, { outcome: "failed", preRestoreBackup: "pre-restore.sqlite" });

		expect(await requestRevertOnOpenFailure(layout.root, DB_FILE_NAME)).toBe(false);
		expect(JSON.parse(await readFile(layout.markerPath, "utf8"))).toEqual({
			path: layout.dbPath,
			outcome: "failed",
			preRestoreBackup: "pre-restore.sqlite",
		});
	} finally {
		cleanup(layout);
	}
});
