import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { existingInstallationEvidence } from "./database-boot.guard";

const DB_FILE_NAME = "reelvault.sqlite";

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "rv-boot-guard-"));
	try {
		await run(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test("a fresh data directory has no installation evidence", async () => {
	await withRoot(async (root) => {
		expect(await existingInstallationEvidence(join(root, DB_FILE_NAME))).toEqual([]);
	});
});

test("the log folder, secrets file and instance lock a first boot creates are not evidence", async () => {
	await withRoot(async (root) => {
		mkdirSync(join(root, "logs"));
		writeFileSync(join(root, "secrets.env"), "BETTER_AUTH_SECRET=generated\n");
		writeFileSync(join(root, "reelvault.pid"), "4242\n");

		expect(await existingInstallationEvidence(join(root, DB_FILE_NAME))).toEqual([]);
	});
});

test("a missing database beside ReelVault data directories is reported by name", async () => {
	await withRoot(async (root) => {
		mkdirSync(join(root, "images"));
		mkdirSync(join(root, "backups"));
		mkdirSync(join(root, "library-icons"));

		expect((await existingInstallationEvidence(join(root, DB_FILE_NAME))).toSorted()).toEqual(["backups", "images", "library-icons"]);
	});
});

test("leftover WAL sidecars without a database count as a vanished installation", async () => {
	await withRoot(async (root) => {
		const dbPath = join(root, DB_FILE_NAME);
		writeFileSync(`${dbPath}-wal`, "wal-bytes");

		expect(await existingInstallationEvidence(dbPath)).toEqual([`${DB_FILE_NAME}-wal`]);
	});
});

test("an existing non-empty database is not reported even beside other data", async () => {
	await withRoot(async (root) => {
		const dbPath = join(root, DB_FILE_NAME);
		writeFileSync(dbPath, "SQLite format 3\0");
		mkdirSync(join(root, "images"));

		expect(await existingInstallationEvidence(dbPath)).toEqual([]);
	});
});

test("an empty database file is treated as missing", async () => {
	await withRoot(async (root) => {
		const dbPath = join(root, DB_FILE_NAME);
		writeFileSync(dbPath, "");
		mkdirSync(join(root, "plugins"));

		expect(await existingInstallationEvidence(dbPath)).toEqual(["plugins"]);
	});
});
