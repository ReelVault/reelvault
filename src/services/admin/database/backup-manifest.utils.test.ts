import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { env } from "@/config/env.config";
import { SERVER_VERSION } from "@/config/version.constants";
import { MIGRATIONS_DIR } from "@/integrations/drizzle-orm/constants/migrations.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { removeTree } from "@/utils/filesystem/directory.utils";

import {
	backupManifestPath,
	cachedBackupManifestInspection,
	createManifestStatusCache,
	inspectBackupManifest,
	verifyWrittenBackupManifest,
	writeBackupManifest,
} from "./backup-manifest.utils";

/** sha256 of these exact bytes, computed outside the implementation. */
const FIXTURE_BYTES = "reelvault backup manifest fixture\n";
const FIXTURE_SHA256 = "ba79f5f96732006b4459e60b8ad6cc6c74d3d6d3b2bcfb390dd60ef9cd86d676";
const FIXTURE_SIZE = 34;

let fixtureDir: string;
let backupPath: string;

/**
 * Pinned so the manifest's secret tag is a literal: HMAC-SHA256 of the domain
 * label under "manifest-test-secret", first 16 hex chars, computed outside the code.
 */
const MANIFEST_SECRET_FINGERPRINT = "3545039d09804dc7";
const originalSecret = env.BETTER_AUTH_SECRET;
env.BETTER_AUTH_SECRET = "manifest-test-secret";
afterAll(() => {
	env.BETTER_AUTH_SECRET = originalSecret;
});

beforeAll(() => databaseFactory.migrate());

beforeEach(async () => {
	fixtureDir = await mkdtemp(join(tmpdir(), "rv-backup-manifest-test-"));
	backupPath = join(fixtureDir, "backup.sqlite");
	await writeFile(backupPath, FIXTURE_BYTES);
});

afterEach(async () => {
	await removeTree(fixtureDir);
});

/** A whole-second mtime survives the write/utimes round-trip exactly, so the cache key (`path|size|mtimeMs`) still hits after the swap. */
const WHOLE_SECOND_MTIME = new Date("2026-01-01T00:00:00.000Z");

/** Flips one byte without changing the size or the (whole-second) mtime the cache key reads. */
async function mutateSameSizePreservingMtime(path: string): Promise<void> {
	const bytes = Buffer.from(await Bun.file(path).arrayBuffer());
	bytes[24] = (bytes[24] ?? 0) ^ 0x01;
	await writeFile(path, bytes);
	await utimes(path, WHOLE_SECOND_MTIME, WHOLE_SECOND_MTIME);
}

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
			secretFingerprint: MANIFEST_SECRET_FINGERPRINT,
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

describe("written backup manifest verification", () => {
	test("accepts a sidecar that matches the manifest just written", async () => {
		const manifest = await writeBackupManifest(backupPath, { createdAt: "2026-11-28T10:00:00.000Z" });

		expect(await verifyWrittenBackupManifest(backupPath, manifest)).toMatchObject({
			status: "valid",
			manifest: { sha256: FIXTURE_SHA256, sizeBytes: FIXTURE_SIZE, createdAt: "2026-11-28T10:00:00.000Z" },
		});
	});

	test("refuses a sidecar whose size differs from the manifest just written", async () => {
		const manifest = await writeBackupManifest(backupPath);
		const manifestPath = backupManifestPath(backupPath);
		const onDisk = JSON.parse(await Bun.file(manifestPath).text());
		onDisk.sizeBytes = FIXTURE_SIZE + 1;
		await writeFile(manifestPath, JSON.stringify(onDisk));

		expect(await verifyWrittenBackupManifest(backupPath, manifest)).toMatchObject({ status: "invalid", reason: "size_mismatch" });
	});

	test("refuses a sidecar whose hash differs from the manifest just written", async () => {
		const manifest = await writeBackupManifest(backupPath);
		const manifestPath = backupManifestPath(backupPath);
		const onDisk = JSON.parse(await Bun.file(manifestPath).text());
		onDisk.sha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
		await writeFile(manifestPath, JSON.stringify(onDisk));

		expect(await verifyWrittenBackupManifest(backupPath, manifest)).toMatchObject({ status: "invalid", reason: "checksum_mismatch" });
	});

	test("refuses a sidecar that is not JSON", async () => {
		const manifest = await writeBackupManifest(backupPath);
		await writeFile(backupManifestPath(backupPath), "{not json");

		expect(await verifyWrittenBackupManifest(backupPath, manifest)).toMatchObject({ status: "invalid", reason: "malformed_manifest" });
	});

	test("treats a missing sidecar as legacy after the manifest was written", async () => {
		const manifest = await writeBackupManifest(backupPath);
		await rm(backupManifestPath(backupPath));

		expect(await verifyWrittenBackupManifest(backupPath, manifest)).toEqual({ status: "legacy" });
	});

	test("refuses a sidecar whose migration tags differ from the manifest just written", async () => {
		const manifest = await writeBackupManifest(backupPath);
		const manifestPath = backupManifestPath(backupPath);
		const onDisk = JSON.parse(await Bun.file(manifestPath).text());
		onDisk.migrationTags = ["tampered_tag"];
		onDisk.schemaVersion = "tampered_tag";
		await writeFile(manifestPath, JSON.stringify(onDisk));

		expect(await verifyWrittenBackupManifest(backupPath, manifest)).toMatchObject({
			status: "invalid",
			reason: "migration_tags_mismatch",
		});
	});

	test("refuses a sidecar whose createdAt differs from the manifest just written", async () => {
		const manifest = await writeBackupManifest(backupPath, { createdAt: "2026-11-28T10:00:00.000Z" });
		const manifestPath = backupManifestPath(backupPath);
		const onDisk = JSON.parse(await Bun.file(manifestPath).text());
		onDisk.createdAt = "1999-01-01T00:00:00.000Z";
		await writeFile(manifestPath, JSON.stringify(onDisk));

		expect(await verifyWrittenBackupManifest(backupPath, manifest)).toMatchObject({ status: "invalid", reason: "malformed_manifest" });
	});

	test("accepts same-size backup bytes mutated after the manifest write while the full inspection refuses them", async () => {
		const manifest = await writeBackupManifest(backupPath, { createdAt: "2026-11-28T10:00:00.000Z" });
		const bytes = Buffer.from(await Bun.file(backupPath).arrayBuffer());
		bytes[24] = (bytes[24] ?? 0) ^ 0x01;
		await writeFile(backupPath, bytes);

		expect(await verifyWrittenBackupManifest(backupPath, manifest)).toMatchObject({
			status: "valid",
			manifest: { sha256: FIXTURE_SHA256, sizeBytes: FIXTURE_SIZE },
		});
		expect(await inspectBackupManifest(backupPath)).toMatchObject({ status: "invalid", reason: "checksum_mismatch" });
	});
});

describe("cached backup manifest inspection", () => {
	test("a same-size byte swap is re-verified once the cache TTL expires", async () => {
		await writeBackupManifest(backupPath);
		await utimes(backupPath, WHOLE_SECOND_MTIME, WHOLE_SECOND_MTIME);
		const cache = createManifestStatusCache({ ttlMs: 50 });

		// The fixture bytes are no database, so the full inspection stops at the
		// migration-tags check; the checksum check runs earlier and only a
		// re-inspection after the swap can reach it.
		expect(await cachedBackupManifestInspection(backupPath, cache)).toMatchObject({
			status: "invalid",
			reason: "migration_tags_mismatch",
		});

		await mutateSameSizePreservingMtime(backupPath);
		await new Promise((resolve) => {
			setTimeout(resolve, 80);
		});

		expect(await cachedBackupManifestInspection(backupPath, cache)).toMatchObject({ status: "invalid", reason: "checksum_mismatch" });
	});
});
