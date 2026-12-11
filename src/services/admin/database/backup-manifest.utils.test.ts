import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SERVER_VERSION } from "@/config/version.constants";
import { MIGRATIONS_DIR } from "@/integrations/drizzle-orm/constants/migrations.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { backupManifestPath, inspectBackupManifest, writeBackupManifest } from "./backup-manifest.utils";

/** sha256 of these exact bytes, computed outside the implementation. */
const FIXTURE_BYTES = "reelvault backup manifest fixture\n";
const FIXTURE_SHA256 = "ba79f5f96732006b4459e60b8ad6cc6c74d3d6d3b2bcfb390dd60ef9cd86d676";
const FIXTURE_SIZE = 34;

let fixtureDir: string;
let backupPath: string;

beforeAll(() => databaseFactory.migrate());

beforeEach(async () => {
	fixtureDir = await mkdtemp(join(tmpdir(), "rv-backup-manifest-test-"));
	backupPath = join(fixtureDir, "backup.sqlite");
	await writeFile(backupPath, FIXTURE_BYTES);
});

afterEach(async () => {
	await removeTree(fixtureDir);
});

/** Migration folder tags fixed by the files shipped with this server. */
function shippedTags(): string[] {
	return readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name);
}

describe("backup manifests", () => {
	test("writes a sidecar with the digest and size of the exact backup bytes", async () => {
		const manifest = await writeBackupManifest(backupPath, { createdAt: "2026-11-28T10:00:00.000Z" });

		expect(manifest).toMatchObject({
			formatVersion: 1,
			sha256: FIXTURE_SHA256,
			sizeBytes: FIXTURE_SIZE,
			createdAt: "2026-11-28T10:00:00.000Z",
			serverVersion: SERVER_VERSION,
		});
		expect(shippedTags()).toContain(manifest.schemaVersion ?? "");
		expect(manifest.migrationTags.every((tag) => shippedTags().includes(tag))).toBe(true);

		const onDisk = JSON.parse(await Bun.file(backupManifestPath(backupPath)).text());
		expect(onDisk).toMatchObject({ formatVersion: 1, sha256: FIXTURE_SHA256, sizeBytes: FIXTURE_SIZE });
	});

	test("treats a backup without a sidecar as legacy", async () => {
		expect(await inspectBackupManifest(backupPath)).toEqual({ status: "legacy" });
	});

	test("reports a changed checksum as invalid", async () => {
		await writeBackupManifest(backupPath);
		const bytes = Buffer.from(await Bun.file(backupPath).arrayBuffer());
		bytes[24] = (bytes[24] ?? 0) ^ 0x01;
		await writeFile(backupPath, bytes);

		expect(await inspectBackupManifest(backupPath)).toMatchObject({ status: "invalid", reason: "checksum_mismatch" });
	});

	test("reports a changed size as invalid", async () => {
		await writeBackupManifest(backupPath);
		await writeFile(backupPath, `${FIXTURE_BYTES}x`);

		expect(await inspectBackupManifest(backupPath)).toMatchObject({ status: "invalid", reason: "size_mismatch" });
	});

	test("reports migration tags that do not describe the backup as invalid", async () => {
		await writeBackupManifest(backupPath);
		const manifestPath = backupManifestPath(backupPath);
		const manifest = JSON.parse(await Bun.file(manifestPath).text());
		manifest.migrationTags = ["shipped_later_migration"];
		manifest.schemaVersion = "shipped_later_migration";
		await writeFile(manifestPath, JSON.stringify(manifest));

		expect(await inspectBackupManifest(backupPath)).toMatchObject({ status: "invalid", reason: "migration_tags_mismatch" });
	});
});
