import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RESTORE_MARKER_FILE_NAME, recoverPendingRestoreSwap } from "./restore-marker.recovery";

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
