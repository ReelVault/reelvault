import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { serverConfig } from "@/config/server/server.config";
import { CORE_ARTIFACTS_OWNER } from "@/integrations/drizzle-orm/constants/media-artifacts.constants";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import {
	computeTrickplayPathKey,
	createTrickplayStorageKey,
	resolveArtifactPath,
	TRICKPLAY_MANIFEST_FILE,
	type TrickplayManifestArtifact,
} from "@/modules/trickplay/trickplay-storage.utils";
import { mediaArtifactsRepository } from "@/repositories/media-artifacts.repository";
import { mediaArtifactsService } from "@/services/artifacts/media-artifacts.service";
import { writeTrickplayManifest } from "@/services/trickplay/trickplay-adoption.service";
import {
	deleteOrphanTrickplayDirectories,
	migrateTrickplayStorage,
	reportTrickplayStorage,
} from "@/services/trickplay/trickplay-storage-migration.service";
import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";

const db = useTestDatabase();
let libraryRoot = "";
let mediaFileId = "";
let filePath = "";
let pathKey = "";
let artifacts: TrickplayManifestArtifact[] = [];
let globalDirectory = "";

beforeEach(async () => {
	mediaArtifactsService.invalidateByteTotals();
	libraryRoot = await mkdtemp(join(tmpdir(), "rv-trickplay-migrate-"));
	filePath = join(libraryRoot, "movie.mkv");
	mediaFileId = await insertMovieMediaFile(db.client(), filePath, "migrate-movie");
	await db
		.client()
		.update(schema.mediaFiles)
		.set({ duration: 60, size: 1_000, sourceMtimeMs: 1_700_000_000_000 })
		.where(eq(schema.mediaFiles.id, mediaFileId));
	pathKey = computeTrickplayPathKey(filePath);
	artifacts = ["sprite-1", "vtt-1"].map((id) => ({
		id,
		contentType: id === "vtt-1" ? ("text/vtt" as const) : ("image/webp" as const),
		storageKey: createTrickplayStorageKey("sidecar", filePath, pathKey, id),
	}));
	globalDirectory = join(serverConfig.paths.artifacts, "trickplay", pathKey.slice(0, 2), pathKey);
	await mkdir(join(libraryRoot, ".reelvault-trickplay"), { recursive: true });

	for (const artifact of artifacts) {
		await writeFile(resolveArtifactPath(artifact.storageKey), `content:${artifact.id}`);
	}
	await writeTrickplayManifest({
		filePath,
		pathKey,
		size: 1_000,
		mtimeMs: 1_700_000_000_000,
		frames: 1,
		sprites: 1,
		storageMode: "sidecar",
		artifacts,
	});
	await writeFile(
		resolveArtifactPath(artifacts[1]?.storageKey ?? ""),
		`WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n/v1/media-files/${mediaFileId}/artifacts/sprite-1#xywh=0,0,320,180\n`,
	);
	await mediaArtifactsService.adoptStored(
		CORE_ARTIFACTS_OWNER,
		artifacts.map((artifact) => ({
			id: artifact.id,
			mediaFileId,
			kind: "trickplay" as const,
			contentType: artifact.contentType,
			storageKey: artifact.storageKey,
		})),
	);
});

afterEach(async () => {
	mediaArtifactsService.invalidateByteTotals();
	await rm(libraryRoot, { recursive: true, force: true });
	await rm(globalDirectory, { recursive: true, force: true });
});

describe("migrateTrickplayStorage", () => {
	test("moves a generation to global storage and keeps its artifact ids", async () => {
		const result = await migrateTrickplayStorage({ to: "global" });

		expect(result.items).toEqual([{ mediaFileId, status: "moved", from: "sidecar", to: "global" }]);
		const rows = await mediaArtifactsRepository.findByMediaFileId(mediaFileId);
		expect(rows.map((row) => row.id).toSorted()).toEqual(["sprite-1", "vtt-1"]);
		expect(rows.every((row) => row.storageKey.startsWith("trickplay/global/"))).toBe(true);
		const sprite = rows.find((row) => row.contentType === "image/webp");
		expect(await Bun.file(resolveArtifactPath(sprite?.storageKey ?? "")).text()).toBe("content:sprite-1");
		const cueTrack = rows.find((row) => row.contentType === "text/vtt");
		expect(await Bun.file(resolveArtifactPath(cueTrack?.storageKey ?? "")).text()).toContain(
			`/v1/media-files/${mediaFileId}/artifacts/sprite-1`,
		);
	});

	test("a dry run changes neither rows nor files", async () => {
		const before = (await mediaArtifactsRepository.findByMediaFileId(mediaFileId)).map((row) => row.storageKey).toSorted();

		const result = await migrateTrickplayStorage({ to: "global", dryRun: true });

		expect(result.items).toEqual([{ mediaFileId, status: "dry-run", from: "sidecar", to: "global", reason: "would-move" }]);
		expect((await mediaArtifactsRepository.findByMediaFileId(mediaFileId)).map((row) => row.storageKey).toSorted()).toEqual(before);
	});

	test("a generation already in the target mode is left alone", async () => {
		expect(await migrateTrickplayStorage({ to: "sidecar" })).toEqual({
			to: "sidecar",
			dryRun: false,
			items: [{ mediaFileId, status: "skipped", from: "sidecar", to: "sidecar", reason: "already-there" }],
		});
	});

	test("a generation without a manifest is reported as failed", async () => {
		const sidecarDir = join(libraryRoot, ".reelvault-trickplay");
		await rm(join(sidecarDir, TRICKPLAY_MANIFEST_FILE), { force: true });

		const result = await migrateTrickplayStorage({ to: "global" });

		expect(result.items).toEqual([
			{ mediaFileId, status: "failed", from: "sidecar", to: "global", code: "trickplay.migration_manifest_missing" },
		]);
	});
});

describe("reportTrickplayStorage and orphan cleanup", () => {
	test("counts generations, including the missing manifest", async () => {
		expect(await reportTrickplayStorage()).toMatchObject({ generations: 1, sidecar: 1, global: 0, withManifest: 1 });
	});

	test("orphan cleanup needs confirm and reports the paths first", async () => {
		const orphanDir = join(serverConfig.paths.artifacts, "old-media-file-id");
		await Bun.write(join(orphanDir, "old.webp"), "orphan");
		try {
			const preview = await deleteOrphanTrickplayDirectories({ onlyPaths: [orphanDir] });
			expect(preview.dryRun).toBe(true);
			expect(preview.paths).toContain(orphanDir);
			expect(await Bun.file(join(orphanDir, "old.webp")).text()).toBe("orphan");

			const removed = await deleteOrphanTrickplayDirectories({ confirm: true, onlyPaths: [orphanDir] });
			expect(removed).toMatchObject({ dryRun: false, deleted: 1 });
			expect(await Bun.file(join(orphanDir, "old.webp")).exists()).toBe(false);
		} finally {
			await rm(orphanDir, { recursive: true, force: true });
		}
	});
});
