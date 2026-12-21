import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";

import { serverConfig } from "@/config/server/server.config";
import { CORE_ARTIFACTS_OWNER } from "@/integrations/drizzle-orm/constants/media-artifacts.constants";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { TRICKPLAY_ARTIFACT_KIND } from "@/modules/trickplay/trickplay-artifacts.utils";
import {
	computeTrickplayPathKey,
	createTrickplayStorageKey,
	parseTrickplayManifest,
	resolveArtifactPath,
	trickplayManifestFileName,
} from "@/modules/trickplay/trickplay-storage.utils";
import { mediaArtifactsRepository } from "@/repositories/artifacts/media-artifacts.repository";
import { mediaArtifactsService } from "@/services/artifacts/media-artifacts.service";
import { recoverLegacyTrickplayGenerations } from "@/services/trickplay/trickplay-legacy-recovery.service";

import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";

const db = useTestDatabase();
const cleanupPaths: string[] = [];
const spriteId = "sprite-1";
const vttId = "vtt-1";

afterEach(async () => {
	await mediaArtifactsService.invalidateByteTotals();
	for (const path of cleanupPaths.splice(0)) await rm(path, { recursive: true, force: true });
});

interface LegacyMediaRow {
	readonly id: string;
	readonly filePath: string;
	readonly size: number | null;
	readonly mtimeMs: number | null;
}

interface LegacyArtifactRow {
	readonly id: string;
	readonly mediaFileId: string;
	readonly contentType: string;
	readonly storageKey: string;
}

/** The previous release's `media_files` and `media_artifacts` tables, as a real SQLite file. */
async function writeLegacyBackup(mediaFiles: readonly LegacyMediaRow[], artifacts: readonly LegacyArtifactRow[]): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "rv-trickplay-backup-"));
	cleanupPaths.push(root);
	const backupPath = join(root, "previous.sqlite");
	const backup = new Database(backupPath);
	try {
		backup.run("CREATE TABLE media_files (id text PRIMARY KEY, file_path text NOT NULL, file_size integer, source_mtime_ms integer)");
		backup.run(
			"CREATE TABLE media_artifacts (id text PRIMARY KEY, stable_key text NOT NULL, media_file_id text NOT NULL, plugin_id text NOT NULL, kind text NOT NULL, content_type text NOT NULL, storage_key text NOT NULL)",
		);
		for (const row of mediaFiles) backup.run("INSERT INTO media_files VALUES (?, ?, ?, ?)", [row.id, row.filePath, row.size, row.mtimeMs]);
		for (const row of artifacts) {
			backup.run("INSERT INTO media_artifacts VALUES (?, ?, ?, ?, ?, ?, ?)", [
				row.id,
				`stable-${row.id}`,
				row.mediaFileId,
				CORE_ARTIFACTS_OWNER,
				TRICKPLAY_ARTIFACT_KIND,
				row.contentType,
				row.storageKey,
			]);
		}
	} finally {
		backup.close();
	}

	return backupPath;
}

function cueTrack(oldMediaFileId: string): string {
	return [
		"WEBVTT",
		"",
		"00:00:00.000 --> 00:00:05.000",
		`/v1/media-files/${oldMediaFileId}/artifacts/${spriteId}#xywh=0,0,320,180`,
		"",
		"00:00:05.000 --> 00:00:10.000",
		`/v1/media-files/${oldMediaFileId}/artifacts/${spriteId}#xywh=320,0,320,180`,
		"",
	].join("\n");
}

/** A legacy generation on disk: `<artifacts>/<old media file id>/{sprite,vtt}`, no manifest. */
async function seedLegacyGeneration(oldMediaFileId: string): Promise<{ directory: string; sprite: string; vtt: string }> {
	const directory = join(serverConfig.paths.artifacts, oldMediaFileId);
	const sprite = join(directory, spriteId);
	const vtt = join(directory, vttId);
	await mkdir(directory, { recursive: true });
	await writeFile(sprite, "sprite-bytes");
	await writeFile(vtt, cueTrack(oldMediaFileId));
	cleanupPaths.push(directory);

	return { directory, sprite, vtt };
}

async function seedCurrentMovie(filePath: string, metadataId: string): Promise<string> {
	const mediaFileId = await insertMovieMediaFile(db.client(), filePath, metadataId);
	await db
		.client()
		.update(schema.mediaFiles)
		.set({ size: 1_000, sourceMtimeMs: 1_700_000_000_000 })
		.where(eq(schema.mediaFiles.id, mediaFileId));

	return mediaFileId;
}

function legacyArtifacts(oldMediaFileId: string, contentType = "text/vtt"): LegacyArtifactRow[] {
	return [
		{ id: spriteId, mediaFileId: oldMediaFileId, contentType: "image/webp", storageKey: `${oldMediaFileId}/${spriteId}` },
		{ id: vttId, mediaFileId: oldMediaFileId, contentType, storageKey: `${oldMediaFileId}/${vttId}` },
	];
}

test("recovers a legacy generation mapped through a matching backup without ffmpeg", async () => {
	const libraryRoot = await mkdtemp(join(tmpdir(), "rv-trickplay-recover-"));
	cleanupPaths.push(libraryRoot);
	const filePath = join(libraryRoot, "Movie (2020)", "movie.mkv");
	const mediaFileId = await seedCurrentMovie(filePath, "recover-movie");
	const oldMediaFileId = "old-movie-file-id";
	const legacy = await seedLegacyGeneration(oldMediaFileId);
	const pathKey = computeTrickplayPathKey(filePath);
	const destinationDirectory = join(serverConfig.paths.artifacts, "trickplay", pathKey.slice(0, 2), pathKey);
	cleanupPaths.push(destinationDirectory);
	const backupPath = await writeLegacyBackup(
		[{ id: oldMediaFileId, filePath, size: 1_000, mtimeMs: 1_700_000_000_000 }],
		legacyArtifacts(oldMediaFileId),
	);

	const result = await recoverLegacyTrickplayGenerations({ backupPath });

	expect(result).toMatchObject({ fromBackup: backupPath, to: "global", dryRun: false, recovered: 1 });
	expect(result.items.find((item) => item.directory === legacy.directory)).toEqual({
		directory: legacy.directory,
		oldMediaFileId,
		status: "recovered",
		mediaFileId,
		artifacts: 2,
		bytes: Buffer.byteLength("sprite-bytes") + Buffer.byteLength(cueTrack(oldMediaFileId)),
	});
	const rows = await mediaArtifactsRepository.findByMediaFileId(mediaFileId);
	expect(rows.map((row) => row.id).toSorted()).toEqual([spriteId, vttId]);
	expect(rows.every((row) => row.storageKey.startsWith("trickplay/global/"))).toBe(true);
	expect(await Bun.file(legacy.sprite).exists()).toBe(false);

	const spriteRow = rows.find((row) => row.contentType === "image/webp");
	expect(await Bun.file(resolveArtifactPath(spriteRow?.storageKey ?? "")).text()).toBe("sprite-bytes");
	const vttRow = rows.find((row) => row.contentType === "text/vtt");
	const rewritten = await Bun.file(resolveArtifactPath(vttRow?.storageKey ?? "")).text();
	expect(rewritten).toContain(`/v1/media-files/${mediaFileId}/artifacts/${spriteId}#xywh=0,0,320,180`);
	expect(rewritten).not.toContain(oldMediaFileId);

	const manifest = parseTrickplayManifest(await Bun.file(join(destinationDirectory, trickplayManifestFileName(pathKey))).text());
	expect(manifest).toMatchObject({ pathKey, filePath, size: 1_000, mtimeMs: 1_700_000_000_000, frames: 2, sprites: 1 });
	expect(manifest?.artifacts.map((artifact) => artifact.id).toSorted()).toEqual([spriteId, vttId]);
	expect(await Bun.file(legacy.directory).exists()).toBe(false);
});

test("a dry run reports the recovery and changes nothing", async () => {
	const libraryRoot = await mkdtemp(join(tmpdir(), "rv-trickplay-recover-dry-"));
	cleanupPaths.push(libraryRoot);
	const filePath = join(libraryRoot, "movie.mkv");
	await seedCurrentMovie(filePath, "recover-dry-movie");
	const oldMediaFileId = "old-dry-file-id";
	const legacy = await seedLegacyGeneration(oldMediaFileId);
	const backupPath = await writeLegacyBackup(
		[{ id: oldMediaFileId, filePath, size: 1_000, mtimeMs: 1_700_000_000_000 }],
		legacyArtifacts(oldMediaFileId),
	);

	const result = await recoverLegacyTrickplayGenerations({ backupPath, dryRun: true });

	expect(result.recovered).toBe(0);
	expect(result.items.find((item) => item.directory === legacy.directory)).toMatchObject({
		status: "dry-run",
		reason: "would-recover",
		artifacts: 2,
	});
	expect(await mediaArtifactsRepository.findMany()).toEqual([]);
	expect(await Bun.file(legacy.sprite).text()).toBe("sprite-bytes");
	expect(await Bun.file(legacy.vtt).text()).toBe(cueTrack(oldMediaFileId));
	const pathKey = computeTrickplayPathKey(filePath);
	expect(await Bun.file(join(serverConfig.paths.artifacts, "trickplay", pathKey.slice(0, 2), pathKey)).exists()).toBe(false);
});

test("without a backup it refuses to guess and reports every directory", async () => {
	const oldMediaFileId = "old-unmapped-file-id";
	const legacy = await seedLegacyGeneration(oldMediaFileId);

	const result = await recoverLegacyTrickplayGenerations();

	expect(result.fromBackup).toBeNull();
	expect(result.items.find((item) => item.directory === legacy.directory)).toMatchObject({
		directory: legacy.directory,
		oldMediaFileId,
		status: "unmapped",
		reason: "no-backup",
		artifacts: 0,
	});
	expect(await mediaArtifactsRepository.findMany()).toEqual([]);
	expect(await Bun.file(legacy.vtt).exists()).toBe(true);
});

test("an id missing from the backup or from the current database stays unmapped", async () => {
	const libraryRoot = await mkdtemp(join(tmpdir(), "rv-trickplay-unmapped-"));
	cleanupPaths.push(libraryRoot);
	const filePath = join(libraryRoot, "movie.mkv");
	await seedCurrentMovie(filePath, "recover-unmapped-movie");
	const knownId = "backup-only-file-id";
	const unknownId = "no-backup-file-id";
	const known = await seedLegacyGeneration(knownId);
	const unknown = await seedLegacyGeneration(unknownId);
	const backupPath = await writeLegacyBackup(
		[{ id: knownId, filePath: join(libraryRoot, "other.mkv"), size: 1_000, mtimeMs: 1_700_000_000_000 }],
		legacyArtifacts(knownId),
	);

	const result = await recoverLegacyTrickplayGenerations({ backupPath });
	const byDirectory = new Map(result.items.map((item) => [item.directory, item]));

	expect(byDirectory.get(known.directory)).toMatchObject({ status: "unmapped", reason: "current-media-file-missing" });
	expect(byDirectory.get(unknown.directory)).toMatchObject({ status: "unmapped", reason: "backup-media-file-missing" });
	expect(await mediaArtifactsRepository.findMany()).toEqual([]);
	expect(await Bun.file(known.vtt).exists()).toBe(true);
	expect(await Bun.file(unknown.vtt).exists()).toBe(true);
});

test("a media file whose path changed after the backup is refused", async () => {
	const libraryRoot = await mkdtemp(join(tmpdir(), "rv-trickplay-reassigned-"));
	cleanupPaths.push(libraryRoot);
	const backupPathOnDisk = join(libraryRoot, "movie.mkv");
	await seedCurrentMovie(backupPathOnDisk, "recover-reassigned-movie");
	const oldMediaFileId = "reassigned-old-file-id";
	// The row that used to own the legacy generation was renamed; another file
	// now sits at the path the backup still records.
	await seedCurrentMovie(join(libraryRoot, "renamed.mkv"), "recover-reassigned-renamed");
	await db.client().update(schema.mediaFiles).set({ id: oldMediaFileId }).where(eq(schema.mediaFiles.fileName, "renamed.mkv"));
	const legacy = await seedLegacyGeneration(oldMediaFileId);
	const backupPath = await writeLegacyBackup(
		[{ id: oldMediaFileId, filePath: backupPathOnDisk, size: 1_000, mtimeMs: 1_700_000_000_000 }],
		legacyArtifacts(oldMediaFileId),
	);

	const result = await recoverLegacyTrickplayGenerations({ backupPath });

	expect(result.items.find((item) => item.directory === legacy.directory)).toMatchObject({
		directory: legacy.directory,
		status: "unmapped",
		reason: "media-file-path-changed",
	});
	expect(await mediaArtifactsRepository.findMany()).toEqual([]);
	expect(await Bun.file(legacy.vtt).exists()).toBe(true);
});

test("an existing destination is reported and never overwritten", async () => {
	const libraryRoot = await mkdtemp(join(tmpdir(), "rv-trickplay-conflict-"));
	cleanupPaths.push(libraryRoot);
	const filePath = join(libraryRoot, "movie.mkv");
	const mediaFileId = await seedCurrentMovie(filePath, "recover-conflict-movie");
	const oldMediaFileId = "conflict-old-file-id";
	const legacy = await seedLegacyGeneration(oldMediaFileId);
	const pathKey = computeTrickplayPathKey(filePath);
	const destinationDirectory = join(serverConfig.paths.artifacts, "trickplay", pathKey.slice(0, 2), pathKey);
	const existing = join(destinationDirectory, spriteId);
	await mkdir(destinationDirectory, { recursive: true });
	await writeFile(existing, "sentinel");
	cleanupPaths.push(destinationDirectory);
	const backupPath = await writeLegacyBackup(
		[{ id: oldMediaFileId, filePath, size: 1_000, mtimeMs: 1_700_000_000_000 }],
		legacyArtifacts(oldMediaFileId),
	);

	const result = await recoverLegacyTrickplayGenerations({ backupPath });

	expect(result.items.find((item) => item.directory === legacy.directory)).toMatchObject({
		directory: legacy.directory,
		status: "skipped",
		code: "trickplay.recovery_destination_exists",
		reason: "destination-exists",
	});
	expect(await Bun.file(existing).text()).toBe("sentinel");
	expect(await mediaArtifactsRepository.findByMediaFileId(mediaFileId)).toEqual([]);
	expect(await Bun.file(legacy.sprite).exists()).toBe(true);
});

test("one unsupported generation does not stop the others", async () => {
	const libraryRoot = await mkdtemp(join(tmpdir(), "rv-trickplay-batch-"));
	cleanupPaths.push(libraryRoot);
	const filePath = join(libraryRoot, "good.mkv");
	const goodMediaFileId = await seedCurrentMovie(filePath, "recover-batch-good");
	await seedCurrentMovie(join(libraryRoot, "bad.mkv"), "recover-batch-bad");
	const goodId = "batch-good-file-id";
	const badId = "batch-bad-file-id";
	const good = await seedLegacyGeneration(goodId);
	const bad = await seedLegacyGeneration(badId);
	const backupPath = await writeLegacyBackup(
		[
			{ id: goodId, filePath, size: 1_000, mtimeMs: 1_700_000_000_000 },
			{ id: badId, filePath: join(libraryRoot, "bad.mkv"), size: 1_000, mtimeMs: 1_700_000_000_000 },
		],
		[
			...legacyArtifacts(goodId),
			{ id: "bad-artifact", mediaFileId: badId, contentType: "application/pdf", storageKey: `${badId}/bad-artifact` },
		],
	);

	const result = await recoverLegacyTrickplayGenerations({ backupPath });
	const byDirectory = new Map(result.items.map((item) => [item.directory, item]));

	expect(byDirectory.get(good.directory)).toMatchObject({ status: "recovered", mediaFileId: goodMediaFileId });
	expect(byDirectory.get(bad.directory)).toMatchObject({ status: "failed", code: "trickplay.migration_unsupported_content_type" });
	expect(result.recovered).toBe(1);
	expect(await Bun.file(bad.vtt).exists()).toBe(true);
	expect((await mediaArtifactsRepository.findByMediaFileId(goodMediaFileId)).length).toBe(2);
});

test("recovers into sidecar storage beside the video", async () => {
	const libraryRoot = await mkdtemp(join(tmpdir(), "rv-trickplay-sidecar-"));
	cleanupPaths.push(libraryRoot);
	const videoDirectory = join(libraryRoot, "Movie (2020)");
	await mkdir(videoDirectory, { recursive: true });
	const filePath = join(videoDirectory, "movie.mkv");
	const mediaFileId = await seedCurrentMovie(filePath, "recover-sidecar-movie");
	const oldMediaFileId = "sidecar-old-file-id";
	const legacy = await seedLegacyGeneration(oldMediaFileId);
	const backupPath = await writeLegacyBackup(
		[{ id: oldMediaFileId, filePath, size: 1_000, mtimeMs: 1_700_000_000_000 }],
		legacyArtifacts(oldMediaFileId),
	);

	const result = await recoverLegacyTrickplayGenerations({ backupPath, to: "sidecar" });

	expect(result).toMatchObject({ to: "sidecar", recovered: 1 });
	const sidecarDirectory = join(videoDirectory, ".reelvault-trickplay");
	expect(await Bun.file(join(sidecarDirectory, trickplayManifestFileName(computeTrickplayPathKey(filePath)))).exists()).toBe(true);
	const rows = await mediaArtifactsRepository.findByMediaFileId(mediaFileId);
	expect(rows.every((row) => row.storageKey.startsWith("trickplay/sidecar/"))).toBe(true);
	expect(await Bun.file(legacy.vtt).exists()).toBe(false);
});

test("an aborted recovery sweep drops the cached byte totals", async () => {
	const libraryRoot = await mkdtemp(join(tmpdir(), "rv-trickplay-recover-abort-"));
	cleanupPaths.push(libraryRoot);
	const filePath = join(libraryRoot, "movie.mkv");
	const mediaFileId = await seedCurrentMovie(filePath, "recover-abort-movie");
	const oldMediaFileId = "abort-old-file-id";
	const legacy = await seedLegacyGeneration(oldMediaFileId);
	const backupPath = await writeLegacyBackup(
		[{ id: oldMediaFileId, filePath, size: 1_000, mtimeMs: 1_700_000_000_000 }],
		legacyArtifacts(oldMediaFileId),
	);

	// Warm the core owner's cached total at 0, then store an artifact outside the service.
	expect(await mediaArtifactsService.getStoredBytes(CORE_ARTIFACTS_OWNER)).toBe(0);
	const staleKey = `${mediaFileId}/stale-1`;
	const staleDirectory = join(serverConfig.paths.artifacts, mediaFileId);
	cleanupPaths.push(staleDirectory);
	await mkdir(staleDirectory, { recursive: true });
	await writeFile(join(serverConfig.paths.artifacts, staleKey), "0123456789");
	await db.client().insert(schema.mediaArtifacts).values({
		id: "stale-1",
		stableKey: "stale-1",
		mediaFileId,
		pluginId: CORE_ARTIFACTS_OWNER,
		kind: "chapters",
		contentType: "text/vtt",
		storageKey: staleKey,
	});
	expect(await mediaArtifactsService.getStoredBytes(CORE_ARTIFACTS_OWNER)).toBe(0);

	await expect(recoverLegacyTrickplayGenerations({ backupPath, signal: AbortSignal.abort() })).rejects.toMatchObject({
		name: "CancellationError",
	});

	// The aborted sweep invalidated the totals, so the stored 10 bytes are counted again.
	expect(await mediaArtifactsService.getStoredBytes(CORE_ARTIFACTS_OWNER)).toBe(10);
	expect(await Bun.file(legacy.vtt).exists()).toBe(true);
});

test("a failed manifest write removes the copied files and keeps the legacy generation", async () => {
	const libraryRoot = await mkdtemp(join(tmpdir(), "rv-trickplay-recover-failed-"));
	cleanupPaths.push(libraryRoot);
	const filePath = join(libraryRoot, "Movie (2020)", "movie.mkv");
	await seedCurrentMovie(filePath, "recover-failed-movie");
	const oldMediaFileId = "failed-old-file-id";
	const legacy = await seedLegacyGeneration(oldMediaFileId);
	const pathKey = computeTrickplayPathKey(filePath);
	const destinationDirectory = join(serverConfig.paths.artifacts, "trickplay", pathKey.slice(0, 2), pathKey);
	cleanupPaths.push(destinationDirectory);
	const backupPath = await writeLegacyBackup(
		[{ id: oldMediaFileId, filePath, size: 1_000, mtimeMs: 1_700_000_000_000 }],
		legacyArtifacts(oldMediaFileId),
	);
	mockModuleWithRealExports("@/services/trickplay/trickplay-adoption.service", {
		writeTrickplayManifest: () => Promise.reject(new Error("manifest write failed")),
	});
	let result: Awaited<ReturnType<typeof recoverLegacyTrickplayGenerations>>;
	try {
		result = await recoverLegacyTrickplayGenerations({ backupPath });
	} finally {
		restoreModuleMocks();
	}

	expect(result.items.find((item) => item.directory === legacy.directory)).toMatchObject({
		status: "failed",
		code: "trickplay.recovery_failed",
	});
	expect(await mediaArtifactsRepository.findMany()).toEqual([]);
	// The copied artifacts are cleaned up; the untouched legacy directory is retried next run.
	for (const id of [spriteId, vttId]) {
		expect(await Bun.file(resolveArtifactPath(createTrickplayStorageKey("global", filePath, pathKey, id))).exists()).toBe(false);
	}
	expect(await Bun.file(legacy.sprite).exists()).toBe(true);
	expect(await Bun.file(legacy.vtt).exists()).toBe(true);
});
