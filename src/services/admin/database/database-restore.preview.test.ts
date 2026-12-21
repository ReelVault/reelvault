import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import { removeTree } from "@/utils/filesystem/directory.utils";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports } from "../../../../tests/helpers/module-mock.helper";
import { useRestoreEnvironment } from "../../../../tests/helpers/restore-environment.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { writeBackupManifest } from "./backup-manifest.utils";
import { databaseBackupService } from "./database-backup.service";
import { DatabaseRestoreService, type RestorePreview } from "./database-restore.service";

useRestoreEnvironment();

const requireModule = createRequire(import.meta.url);
const realHashBackupFile = (requireModule("@/services/admin/database/backup-file-hash.utils") as typeof import("./backup-file-hash.utils"))
	.hashBackupFile;
let hashCalls = 0;

// The hash is the expensive step a preview must pay only for the selected backup. Count it without changing what it computes.
mockModuleWithRealExports("@/services/admin/database/backup-file-hash.utils", {
	hashBackupFile: (path: string) => {
		hashCalls++;

		return realHashBackupFile(path);
	},
});

const db = useTestDatabase();
const stubs: Array<{ restore(): void }> = [];
const BACKUP_NAME = "preview.sqlite";
const MAPPING = [{ from: "/old/movies", to: "/new/movies" }];
const FREE_BYTES = 64 * 1024 * 1024;
const ORIGINAL_BACKUPS_DIR = serverConfig.paths.backups;

let backupsDir = "";
let restoreRoot = "";

function service(activeStreams = 0): DatabaseRestoreService {
	return new DatabaseRestoreService(
		() => activeStreams,
		async () => FREE_BYTES,
	);
}

async function seedBackup(
	options: {
		futureTag?: boolean | undefined;
		omitLastTag?: boolean | undefined;
		extraTag?: string | undefined;
		omitSecretFingerprint?: boolean | undefined;
		foreignSecretFingerprint?: boolean | undefined;
	} = {},
): Promise<string> {
	const client = db.client();
	await client.insert(schema.libraries).values({ id: "lib-1", name: "Movies", type: "movies" });
	await client.insert(schema.libraryPaths).values([
		{ id: "path-1", libraryId: "lib-1", stableKey: "old-movies", path: "/old/movies" },
		{ id: "path-2", libraryId: "lib-1", stableKey: "other-root", path: "/other/root" },
	]);
	await client
		.insert(schema.metadata)
		.values({ id: "meta-1", stableKey: "movie-heat", title: "Heat", type: "movie", releaseDate: "1995-12-15", folderPath: "/old/movies" });
	await client.insert(schema.movies).values({ id: "movie-1", stableKey: "movie-heat", metadataId: "meta-1" });
	await client.insert(schema.mediaFiles).values({
		id: "file-1",
		libraryId: "lib-1",
		metadataId: "meta-1",
		movieId: "movie-1",
		fileName: "Heat.mkv",
		filePath: "/old/movies/Heat.mkv",
		size: 1_000,
		duration: 3_600,
		isDefault: true,
	});

	const backupPath = join(backupsDir, BACKUP_NAME);
	db.sqlite().run(`VACUUM INTO '${backupPath}'`);
	const { tags, applied } = databaseMaintenanceRepository.getMigrationStatus();
	const appliedTags = tags.slice(0, applied);
	let migrationTags = appliedTags;
	if (options.futureTag === true) migrationTags = [...appliedTags, "9999_future_release"];
	else if (options.omitLastTag === true) migrationTags = appliedTags.slice(0, -1);
	else if (options.extraTag) migrationTags = [...appliedTags, options.extraTag];
	if (options.futureTag === true || options.omitLastTag === true || options.extraTag) {
		const snapshot = new Database(backupPath);
		snapshot.run("DELETE FROM __drizzle_migrations");
		for (const [index, tag] of migrationTags.entries()) {
			snapshot.run("INSERT INTO __drizzle_migrations (hash, created_at, name, applied_at) VALUES (?, ?, ?, ?)", [
				`hash-${index}`,
				Date.now(),
				tag,
				new Date().toISOString(),
			]);
		}
		snapshot.close();
	}
	const manifest = await writeBackupManifest(backupPath, {
		migrationTags,
		includeSecretFingerprint: options.omitSecretFingerprint === true ? false : undefined,
	});
	if (options.foreignSecretFingerprint === true && manifest.secretFingerprint) {
		// The tag of another server's secret describes a backup this server did not make; only that field changes.
		const fingerprint = manifest.secretFingerprint;
		const foreign = `${fingerprint.startsWith("0") ? "1" : "0"}${fingerprint.slice(1)}`;
		await writeFile(join(backupsDir, `${BACKUP_NAME}.manifest.json`), JSON.stringify({ ...manifest, secretFingerprint: foreign }));
	}

	return BACKUP_NAME;
}

/** A second retained backup, with its own manifest, that a preview of the first must never need to hash. */
async function seedSecondBackup(): Promise<void> {
	const otherPath = join(backupsDir, "other.sqlite");
	db.sqlite().run(`VACUUM INTO '${otherPath}'`);
	await writeBackupManifest(otherPath, {});
}

async function corruptChecksum(fileName: string): Promise<void> {
	const path = join(backupsDir, fileName);
	const bytes = Buffer.from(await readFile(path));
	bytes[24] = (bytes[24] ?? 0) ^ 0x01;
	await writeFile(path, bytes);
}

async function restore(fileName: string, pathRemap?: typeof MAPPING): Promise<unknown> {
	restoreRoot = await mkdtemp(join(tmpdir(), "rv-preview-restore-"));
	stubs.push(
		stubMethod(databaseBackupService, "createBackup", () =>
			Promise.resolve({
				fileName: "pre-restore.sqlite",
				filePath: "/backups/pre-restore.sqlite",
				sizeBytes: 1_024,
				createdAt: "2026-10-09T10:00:00.000Z",
				manifestStatus: "valid" as const,
			}),
		),
	);

	return await service().restore(fileName, restoreRoot, "reelvault.sqlite", process.cwd(), { pathRemap });
}

function stagedRows(): { roots: string[]; files: string[]; folders: Array<string | null> } {
	const staged = new Database(join(restoreRoot, "reelvault.sqlite.restore"), { readonly: true });
	try {
		return {
			roots: staged
				.query<{ path: string }, []>("SELECT path FROM library_paths ORDER BY id")
				.all()
				.map((row) => row.path),
			files: staged
				.query<{ file_path: string }, []>("SELECT file_path FROM media_files")
				.all()
				.map((row) => row.file_path),
			folders: staged
				.query<{ folder_path: string | null }, []>("SELECT folder_path FROM metadata ORDER BY id")
				.all()
				.map((row) => row.folder_path),
		};
	} finally {
		staged.close();
	}
}

afterEach(async () => {
	for (const stub of stubs.splice(0)) stub.restore();
	systemSettingsStore.setRuntimeValue("paths.backups", ORIGINAL_BACKUPS_DIR);
	if (restoreRoot) {
		await removeTree(restoreRoot);
		restoreRoot = "";
	}
	if (backupsDir) {
		await removeTree(backupsDir);
		backupsDir = "";
	}
});

describe("DatabaseRestoreService.preview", () => {
	test("reports backup counts, migration direction and the remap plan without changing live rows", async () => {
		backupsDir = await mkdtemp(join(tmpdir(), "rv-preview-backups-"));
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		const fileName = await seedBackup();
		const before = db.client().select().from(schema.libraryPaths).all();

		const preview = await service().preview(fileName, backupsDir, "reelvault.sqlite", { pathRemap: MAPPING });

		expect(preview.fileName).toBe(fileName);
		expect(preview.manifestStatus).toBe("valid");
		expect(preview.secretFingerprintMismatch).toBe(false);
		expect(preview.missingSecretFingerprint).toBe(false);
		expect(preview.tables.find((table) => table.table === "library_paths")?.rows).toBe(2);
		expect(preview.tables.find((table) => table.table === "media_files")?.rows).toBe(1);
		expect(preview.migration.direction).toBe("same");
		expect(preview.activeStreams).toBe(0);
		expect(preview.blockedByStreams).toBe(false);
		expect(preview.pathRemap.mappings).toEqual(MAPPING);
		expect(preview.pathRemap.rewrites).toEqual({ libraryPaths: 1, mediaFiles: 1 });
		expect(preview.pathRemap.unmappedRoots).toEqual(["/other/root"]);
		expect(db.client().select().from(schema.libraryPaths).all()).toEqual(before);
	});

	test("reports an active stream as blocking unless the caller forces the restore", async () => {
		backupsDir = await mkdtemp(join(tmpdir(), "rv-preview-backups-"));
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		const fileName = await seedBackup();

		const blocked = await service(2).preview(fileName, backupsDir, "reelvault.sqlite");
		const forced = await service(2).preview(fileName, backupsDir, "reelvault.sqlite", { force: true });

		expect(blocked.activeStreams).toBe(2);
		expect(blocked.blockedByStreams).toBe(true);
		expect(forced.blockedByStreams).toBe(false);
	});

	test("reports the disk space needed for the staged copy and the pre-restore backup", async () => {
		backupsDir = await mkdtemp(join(tmpdir(), "rv-preview-backups-"));
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		const fileName = await seedBackup();
		const sizeBytes = (await databaseBackupService.listBackups())[0]?.sizeBytes ?? 0;

		const preview = await service().preview(fileName, backupsDir, "reelvault.sqlite");

		expect(preview.diskSpace).toEqual({ requiredBytes: sizeBytes * 2, availableBytes: FREE_BYTES, sufficient: true });
	});

	test("refuses a preview whose checksum no longer matches its manifest", async () => {
		backupsDir = await mkdtemp(join(tmpdir(), "rv-preview-backups-"));
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		const fileName = await seedBackup();
		await corruptChecksum(fileName);

		await expect(service().preview(fileName, backupsDir, "reelvault.sqlite")).rejects.toMatchObject({
			code: "database.restore_invalid_manifest",
			params: { reason: "checksum_mismatch" },
		});
	});

	test("refuses a preview from a schema newer than this server", async () => {
		backupsDir = await mkdtemp(join(tmpdir(), "rv-preview-backups-"));
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		const fileName = await seedBackup({ futureTag: true });

		await expect(service().preview(fileName, backupsDir, "reelvault.sqlite")).rejects.toMatchObject({
			code: "database.restore_newer_schema",
			params: { unknownTagCount: 1 },
		});
	});

	test("refuses a mapping whose old roots overlap", async () => {
		backupsDir = await mkdtemp(join(tmpdir(), "rv-preview-backups-"));
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		const fileName = await seedBackup();

		await expect(
			service().preview(fileName, backupsDir, "reelvault.sqlite", {
				pathRemap: [
					{ from: "/old", to: "/new" },
					{ from: "/old/movies", to: "/new/movies" },
				],
			}),
		).rejects.toMatchObject({ code: "database.restore_invalid_path_mapping", params: { reason: "overlap" } });
	});

	test("refuses a mapping that traverses out of an absolute root", async () => {
		backupsDir = await mkdtemp(join(tmpdir(), "rv-preview-backups-"));
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		const fileName = await seedBackup();

		await expect(
			service().preview(fileName, backupsDir, "reelvault.sqlite", { pathRemap: [{ from: "/old/../movies", to: "/new" }] }),
		).rejects.toMatchObject({ code: "database.restore_invalid_path_mapping", params: { reason: "traversal" } });
		await expect(
			service().preview(fileName, backupsDir, "reelvault.sqlite", { pathRemap: [{ from: "old/movies", to: "/new" }] }),
		).rejects.toMatchObject({ code: "database.restore_invalid_path_mapping", params: { reason: "not_absolute" } });
	});
});

describe("DatabaseRestoreService.preview secret fingerprint", () => {
	async function previewSeeded(options: Parameters<typeof seedBackup>[0] = {}): Promise<RestorePreview> {
		backupsDir = await mkdtemp(join(tmpdir(), "rv-preview-backups-"));
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		const fileName = await seedBackup(options);

		return await service().preview(fileName, backupsDir, "reelvault.sqlite");
	}

	test("reports a backup sealed under another server secret", async () => {
		const preview = await previewSeeded({ foreignSecretFingerprint: true });

		expect(preview.secretFingerprintMismatch).toBe(true);
		expect(preview.missingSecretFingerprint).toBe(false);
	});

	test("flags a backup whose manifest carries no secret fingerprint as unverifiable", async () => {
		const preview = await previewSeeded({ omitSecretFingerprint: true });

		expect(preview.secretFingerprintMismatch).toBe(false);
		expect(preview.missingSecretFingerprint).toBe(true);
	});
});

describe("DatabaseRestoreService.preview hashing and free space", () => {
	test("previews the selected backup without hashing the other retained backups", async () => {
		backupsDir = await mkdtemp(join(tmpdir(), "rv-preview-backups-"));
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		const fileName = await seedBackup();
		await seedSecondBackup();
		const hashesBefore = hashCalls;

		const preview = await service().preview(fileName, backupsDir, "reelvault.sqlite");

		expect(preview.fileName).toBe(fileName);
		expect(hashCalls - hashesBefore).toBe(1);
	});

	test("binds a valid backup's fingerprint to the digest its preview already hashed", async () => {
		backupsDir = await mkdtemp(join(tmpdir(), "rv-preview-backups-"));
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		const fileName = await seedBackup();
		const manifest = JSON.parse(await readFile(join(backupsDir, `${fileName}.manifest.json`), "utf8")) as {
			sha256: string;
			sizeBytes: number;
			migrationTags: string[];
		};
		const hashesBefore = hashCalls;

		const { preview, fingerprint } = await service().previewWithFingerprint(fileName, backupsDir, "reelvault.sqlite", {
			pathRemap: MAPPING,
		});

		expect(hashCalls - hashesBefore).toBe(1);
		expect(preview.fileName).toBe(fileName);
		expect(preview.manifestStatus).toBe("valid");
		expect(fingerprint).toBe(
			JSON.stringify({
				fileName,
				sha256: manifest.sha256,
				sizeBytes: manifest.sizeBytes,
				migrationTags: manifest.migrationTags,
				manifestStatus: "valid",
				pathRemap: MAPPING,
			}),
		);
	});

	test("hashes a legacy backup once for its fingerprint", async () => {
		backupsDir = await mkdtemp(join(tmpdir(), "rv-preview-backups-"));
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		const fileName = await seedBackup();
		await unlink(join(backupsDir, `${fileName}.manifest.json`));
		const bytes = await readFile(join(backupsDir, fileName));
		const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
		const { tags, applied } = databaseMaintenanceRepository.getMigrationStatus();
		const hashesBefore = hashCalls;

		const { preview, fingerprint } = await service().previewWithFingerprint(fileName, backupsDir, "reelvault.sqlite");

		expect(hashCalls - hashesBefore).toBe(1);
		expect(preview.manifestStatus).toBe("legacy");
		expect(fingerprint).toBe(
			JSON.stringify({
				fileName,
				sha256,
				sizeBytes: bytes.length,
				migrationTags: tags.slice(0, applied),
				manifestStatus: "legacy",
				pathRemap: [],
			}),
		);
	});

	test("previews a legacy backup without hashing it", async () => {
		backupsDir = await mkdtemp(join(tmpdir(), "rv-preview-backups-"));
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		const fileName = await seedBackup();
		await unlink(join(backupsDir, `${fileName}.manifest.json`));
		const hashesBefore = hashCalls;

		const preview = await service().preview(fileName, backupsDir, "reelvault.sqlite");

		expect(preview.manifestStatus).toBe("legacy");
		expect(preview.missingSecretFingerprint).toBe(true);
		expect(hashCalls - hashesBefore).toBe(0);
	});

	test("refuses a preview whose free-space reading never settles at the deadline", async () => {
		backupsDir = await mkdtemp(join(tmpdir(), "rv-preview-backups-"));
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		const fileName = await seedBackup();
		const hanging = new DatabaseRestoreService(
			() => 0,
			() =>
				new Promise<never>(() => {
					// Never settles: the deadline must cut the reading off.
				}),
			20,
		);

		await expect(hanging.preview(fileName, backupsDir, "reelvault.sqlite")).rejects.toMatchObject({
			category: "internal",
			cause: { name: "PromiseTimeoutError" },
		});
	});
});

describe("DatabaseRestoreService.preview migration directions", () => {
	test("labels a backup older than live as an upgrade with one pending migration", async () => {
		backupsDir = await mkdtemp(join(tmpdir(), "rv-preview-backups-"));
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		const fileName = await seedBackup({ omitLastTag: true });

		const preview = await service().preview(fileName, backupsDir, "reelvault.sqlite");

		expect(preview.migration.direction).toBe("upgrade");
		expect(preview.migration.pendingAfterRestore).toBe(1);
	});

	test("labels a backup newer than live as a downgrade without a downgrade migration", async () => {
		backupsDir = await mkdtemp(join(tmpdir(), "rv-preview-backups-"));
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		const newestTag = databaseMaintenanceRepository.getMigrationStatus().tags.at(-1);
		if (!newestTag) throw new Error("Expected an applied migration tag");
		db.sqlite().run("DELETE FROM __drizzle_migrations WHERE name = ?", [newestTag]);
		const fileName = await seedBackup({ extraTag: newestTag });

		const preview = await service().preview(fileName, backupsDir, "reelvault.sqlite");

		expect(preview.migration.direction).toBe("downgrade");
		expect(preview.migration.pendingAfterRestore).toBe(0);
	});
});

describe("DatabaseRestoreService.restore with a path remap", () => {
	test("rewrites only staged rows and re-derives their folder, keeping the live library paths untouched", async () => {
		backupsDir = await mkdtemp(join(tmpdir(), "rv-preview-backups-"));
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		const fileName = await seedBackup();
		const liveBefore = db.client().select().from(schema.libraryPaths).all();

		await restore(fileName, MAPPING);

		expect(stagedRows()).toEqual({
			roots: ["/new/movies", "/other/root"],
			files: ["/new/movies/Heat.mkv"],
			folders: ["/new/movies"],
		});
		expect(db.client().select().from(schema.libraryPaths).all()).toEqual(liveBefore);
	});

	test("keeps the restore acknowledgement and pre-restore backup unchanged", async () => {
		backupsDir = await mkdtemp(join(tmpdir(), "rv-preview-backups-"));
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		const fileName = await seedBackup();

		expect(await restore(fileName, MAPPING)).toMatchObject({
			success: true,
			restarting: true,
			restoredFrom: fileName,
			preRestoreBackup: "pre-restore.sqlite",
			manifestStatus: "valid",
		});
	});

	test("refuses a restore blocked by an active stream before staging anything", async () => {
		backupsDir = await mkdtemp(join(tmpdir(), "rv-preview-backups-"));
		systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
		const fileName = await seedBackup();
		restoreRoot = await mkdtemp(join(tmpdir(), "rv-preview-restore-"));

		await expect(
			service(2).restore(fileName, restoreRoot, "reelvault.sqlite", process.cwd(), { pathRemap: MAPPING }),
		).rejects.toMatchObject({ code: "database.restore_blocked_active_streams", params: { activeStreams: 2 } });
	});
});
