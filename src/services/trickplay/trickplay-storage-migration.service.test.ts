import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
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
	type TrickplayManifestArtifact,
	trickplayManifestFileName,
} from "@/modules/trickplay/trickplay-storage.utils";
import { mediaArtifactsRepository } from "@/repositories/artifacts/media-artifacts.repository";
import { mediaArtifactsService } from "@/services/artifacts/media-artifacts.service";
import { writeTrickplayManifest } from "@/services/trickplay/trickplay-adoption.service";
import {
	deleteOrphanTrickplayDirectories,
	findOrphanTrickplayDirectories,
	migrateTrickplayStorage,
	reportTrickplayStorage,
} from "@/services/trickplay/trickplay-storage-migration.service";

import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";

const db = useTestDatabase();
/** The real rename, captured before any test replaces the fs/promises module. */
const realRename = (createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises")).rename;
const realCopyFile = (createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises")).copyFile;
const realUnlink = (createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises")).unlink;
let libraryRoot = "";
let mediaFileId = "";
let filePath = "";
let pathKey = "";
let artifacts: TrickplayManifestArtifact[] = [];
let globalDirectory = "";

beforeEach(async () => {
	await mediaArtifactsService.invalidateByteTotals();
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
	await mediaArtifactsService.invalidateByteTotals();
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

	test("keeps a separate manifest for each version of a movie that shares a folder", async () => {
		const otherPath = join(libraryRoot, "movie-bluray.mkv");
		const otherId = await insertMovieMediaFile(db.client(), otherPath, "migrate-movie-bluray");
		await db
			.client()
			.update(schema.mediaFiles)
			.set({ duration: 60, size: 2_000, sourceMtimeMs: 1_700_000_000_001 })
			.where(eq(schema.mediaFiles.id, otherId));
		const otherKey = computeTrickplayPathKey(otherPath);
		const otherArtifacts = ["sprite-2", "vtt-2"].map((id) => ({
			id,
			contentType: id === "vtt-2" ? ("text/vtt" as const) : ("image/webp" as const),
			storageKey: createTrickplayStorageKey("sidecar", otherPath, otherKey, id),
		}));
		await writeFile(resolveArtifactPath(otherArtifacts[0]?.storageKey ?? ""), "content:sprite-2");
		await writeFile(
			resolveArtifactPath(otherArtifacts[1]?.storageKey ?? ""),
			"WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nsprite-2#xywh=0,0,320,180\n\n00:00:01.000 --> 00:00:02.000\nsprite-2#xywh=320,0,320,180\n",
		);
		await writeTrickplayManifest({
			filePath: otherPath,
			pathKey: otherKey,
			size: 2_000,
			mtimeMs: 1_700_000_000_001,
			frames: 2,
			sprites: 1,
			storageMode: "sidecar",
			artifacts: otherArtifacts,
		});
		await mediaArtifactsService.adoptStored(
			CORE_ARTIFACTS_OWNER,
			otherArtifacts.map((artifact) => ({ mediaFileId: otherId, kind: "trickplay" as const, ...artifact })),
		);
		const sidecarDirectory = join(libraryRoot, ".reelvault-trickplay");
		expect(await Bun.file(join(sidecarDirectory, trickplayManifestFileName(pathKey))).exists()).toBe(true);
		expect(await Bun.file(join(sidecarDirectory, trickplayManifestFileName(otherKey))).exists()).toBe(true);

		const result = await migrateTrickplayStorage({ to: "global" });

		expect(result.items.map((item) => item.status)).toEqual(["moved", "moved"]);
		const globalOf = (key: string) => join(serverConfig.paths.artifacts, "trickplay", key.slice(0, 2), key, trickplayManifestFileName(key));
		try {
			expect(JSON.parse(await Bun.file(globalOf(pathKey)).text())).toMatchObject({ filePath, frames: 1 });
			expect(JSON.parse(await Bun.file(globalOf(otherKey)).text())).toMatchObject({ filePath: otherPath, frames: 2 });
			expect(await Bun.file(join(sidecarDirectory, trickplayManifestFileName(pathKey))).exists()).toBe(false);
			expect(await Bun.file(join(sidecarDirectory, trickplayManifestFileName(otherKey))).exists()).toBe(false);
		} finally {
			await rm(join(serverConfig.paths.artifacts, "trickplay", otherKey.slice(0, 2), otherKey), { recursive: true, force: true });
		}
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

	test("a generation without a manifest is rebuilt from its rows and cue track", async () => {
		await rm(join(libraryRoot, ".reelvault-trickplay", trickplayManifestFileName(pathKey)), { force: true });

		const result = await migrateTrickplayStorage({ to: "global" });

		expect(result.items).toEqual([{ mediaFileId, status: "moved", from: "sidecar", to: "global" }]);
		const rows = await mediaArtifactsRepository.findByMediaFileId(mediaFileId);
		expect(rows.every((row) => row.storageKey.startsWith("trickplay/global/"))).toBe(true);
	});

	test("a generation without a manifest and without a readable cue track is reported as failed", async () => {
		await rm(join(libraryRoot, ".reelvault-trickplay", trickplayManifestFileName(pathKey)), { force: true });
		await writeFile(resolveArtifactPath(artifacts[1]?.storageKey ?? ""), "not a cue track");

		const result = await migrateTrickplayStorage({ to: "global" });

		expect(result.items).toEqual([
			{ mediaFileId, status: "failed", from: "sidecar", to: "global", code: "trickplay.migration_manifest_missing" },
		]);
	});
});

describe("migrateTrickplayStorage rollback", () => {
	test("a manifest failure restores the rows and files to the previous storage and the next migration still moves them", async () => {
		const beforeKeys = (await mediaArtifactsRepository.findByMediaFileId(mediaFileId)).map((row) => row.storageKey).toSorted();
		mockModuleWithRealExports("@/services/trickplay/trickplay-adoption.service", {
			writeTrickplayManifest: () => Promise.reject(new Error("manifest write failed")),
		});
		let result: Awaited<ReturnType<typeof migrateTrickplayStorage>>;
		try {
			result = await migrateTrickplayStorage({ to: "global" });
		} finally {
			restoreModuleMocks();
		}

		expect(result.items).toEqual([{ mediaFileId, status: "failed", from: "sidecar", to: "global", code: "trickplay.migration_failed" }]);
		expect((await mediaArtifactsRepository.findByMediaFileId(mediaFileId)).map((row) => row.storageKey).toSorted()).toEqual(beforeKeys);
		for (const artifact of artifacts) {
			expect(await Bun.file(resolveArtifactPath(artifact.storageKey)).exists()).toBe(true);
			expect(await Bun.file(resolveArtifactPath(createTrickplayStorageKey("global", filePath, pathKey, artifact.id))).exists()).toBe(false);
		}
		const sprite = artifacts.find((artifact) => artifact.contentType === "image/webp");
		expect(await Bun.file(resolveArtifactPath(sprite?.storageKey ?? "")).text()).toBe("content:sprite-1");
		expect(await Bun.file(join(libraryRoot, ".reelvault-trickplay", trickplayManifestFileName(pathKey))).exists()).toBe(true);

		const retry = await migrateTrickplayStorage({ to: "global" });

		expect(retry.items).toEqual([{ mediaFileId, status: "moved", from: "sidecar", to: "global" }]);
		const rows = await mediaArtifactsRepository.findByMediaFileId(mediaFileId);
		expect(rows.every((row) => row.storageKey.startsWith("trickplay/global/"))).toBe(true);
	});

	test("a failed migration across devices restores the rows and files through the copy fallback and the next migration still moves them", async () => {
		const beforeKeys = (await mediaArtifactsRepository.findByMediaFileId(mediaFileId)).map((row) => row.storageKey).toSorted();
		const sidecarDirectory = join(libraryRoot, ".reelvault-trickplay");
		let crossDeviceRenames = 0;
		const crossDeviceMoves: Array<[string, string]> = [];
		mockModuleWithRealExports("node:fs/promises", {
			rename: async (from: string, to: string) => {
				const crosses =
					(from.startsWith(sidecarDirectory) && to.startsWith(globalDirectory)) ||
					(from.startsWith(globalDirectory) && to.startsWith(sidecarDirectory));
				if (crosses) {
					crossDeviceRenames++;
					crossDeviceMoves.push([from, to]);
					throw Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });
				}

				return await realRename(from, to);
			},
		});
		mockModuleWithRealExports("@/services/trickplay/trickplay-adoption.service", {
			writeTrickplayManifest: () => Promise.reject(new Error("manifest write failed")),
		});
		let result: Awaited<ReturnType<typeof migrateTrickplayStorage>>;
		try {
			result = await migrateTrickplayStorage({ to: "global" });
		} finally {
			restoreModuleMocks();
		}

		// Two artifacts cross devices going forward and the same two cross back in the rollback.
		expect(crossDeviceRenames).toBe(4);
		// The rollback undoes the moves in reverse order: each restore is the exact
		// inverse of a forward move, and the last moved is the first restored.
		const forwardMoves = crossDeviceMoves.slice(0, 2);
		const rollbackMoves = crossDeviceMoves.slice(2);
		expect(rollbackMoves).toEqual(forwardMoves.toReversed().map(([from, to]) => [to, from]));
		expect(result.items).toEqual([{ mediaFileId, status: "failed", from: "sidecar", to: "global", code: "trickplay.migration_failed" }]);
		expect((await mediaArtifactsRepository.findByMediaFileId(mediaFileId)).map((row) => row.storageKey).toSorted()).toEqual(beforeKeys);
		for (const artifact of artifacts) {
			expect(await Bun.file(resolveArtifactPath(artifact.storageKey)).exists()).toBe(true);
			expect(await Bun.file(resolveArtifactPath(createTrickplayStorageKey("global", filePath, pathKey, artifact.id))).exists()).toBe(false);
		}

		const retry = await migrateTrickplayStorage({ to: "global" });

		expect(retry.items).toEqual([{ mediaFileId, status: "moved", from: "sidecar", to: "global" }]);
		const rows = await mediaArtifactsRepository.findByMediaFileId(mediaFileId);
		expect(rows.every((row) => row.storageKey.startsWith("trickplay/global/"))).toBe(true);
		const sprite = rows.find((row) => row.contentType === "image/webp");
		expect(await Bun.file(resolveArtifactPath(sprite?.storageKey ?? "")).text()).toBe("content:sprite-1");
	});
});

describe("migrateTrickplayStorage partial cross-device copy", () => {
	test("a copy that fails midway leaves no destination behind and the next migration still moves the generation", async () => {
		const beforeKeys = (await mediaArtifactsRepository.findByMediaFileId(mediaFileId)).map((row) => row.storageKey).toSorted();
		const sidecarDirectory = join(libraryRoot, ".reelvault-trickplay");
		mockModuleWithRealExports("node:fs/promises", {
			rename: async (from: string, to: string) => {
				const crosses =
					(from.startsWith(sidecarDirectory) && to.startsWith(globalDirectory)) ||
					(from.startsWith(globalDirectory) && to.startsWith(sidecarDirectory));
				if (crosses) throw Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });

				return await realRename(from, to);
			},
			copyFile: async (_from: string, to: string) => {
				await writeFile(to, "partial-");
				throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
			},
		});
		let result: Awaited<ReturnType<typeof migrateTrickplayStorage>>;
		try {
			result = await migrateTrickplayStorage({ to: "global" });
		} finally {
			restoreModuleMocks();
		}

		expect(result.items).toEqual([{ mediaFileId, status: "failed", from: "sidecar", to: "global", code: "trickplay.migration_failed" }]);
		expect((await mediaArtifactsRepository.findByMediaFileId(mediaFileId)).map((row) => row.storageKey).toSorted()).toEqual(beforeKeys);
		for (const artifact of artifacts) {
			expect(await Bun.file(resolveArtifactPath(createTrickplayStorageKey("global", filePath, pathKey, artifact.id))).exists()).toBe(false);
			expect(await Bun.file(resolveArtifactPath(artifact.storageKey)).exists()).toBe(true);
		}
		const sprite = artifacts.find((artifact) => artifact.contentType === "image/webp");
		expect(await Bun.file(resolveArtifactPath(sprite?.storageKey ?? "")).text()).toBe("content:sprite-1");

		const retry = await migrateTrickplayStorage({ to: "global" });

		expect(retry.items).toEqual([{ mediaFileId, status: "moved", from: "sidecar", to: "global" }]);
		const rows = await mediaArtifactsRepository.findByMediaFileId(mediaFileId);
		expect(rows.every((row) => row.storageKey.startsWith("trickplay/global/"))).toBe(true);
	});

	test("a source unlink that fails after the copy leaves no destination behind and the next migration still moves the generation", async () => {
		const beforeKeys = (await mediaArtifactsRepository.findByMediaFileId(mediaFileId)).map((row) => row.storageKey).toSorted();
		const sidecarDirectory = join(libraryRoot, ".reelvault-trickplay");
		mockModuleWithRealExports("node:fs/promises", {
			rename: async (from: string, to: string) => {
				const crosses =
					(from.startsWith(sidecarDirectory) && to.startsWith(globalDirectory)) ||
					(from.startsWith(globalDirectory) && to.startsWith(sidecarDirectory));
				if (crosses) throw Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });

				return await realRename(from, to);
			},
			copyFile: realCopyFile,
			unlink: async (path: string) => {
				if (path.startsWith(sidecarDirectory)) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });

				return await realUnlink(path);
			},
		});
		let result: Awaited<ReturnType<typeof migrateTrickplayStorage>>;
		try {
			result = await migrateTrickplayStorage({ to: "global" });
		} finally {
			restoreModuleMocks();
		}

		expect(result.items).toEqual([{ mediaFileId, status: "failed", from: "sidecar", to: "global", code: "trickplay.migration_failed" }]);
		expect((await mediaArtifactsRepository.findByMediaFileId(mediaFileId)).map((row) => row.storageKey).toSorted()).toEqual(beforeKeys);
		for (const artifact of artifacts) {
			expect(await Bun.file(resolveArtifactPath(createTrickplayStorageKey("global", filePath, pathKey, artifact.id))).exists()).toBe(false);
			expect(await Bun.file(resolveArtifactPath(artifact.storageKey)).exists()).toBe(true);
		}
		const sprite = artifacts.find((artifact) => artifact.contentType === "image/webp");
		expect(await Bun.file(resolveArtifactPath(sprite?.storageKey ?? "")).text()).toBe("content:sprite-1");

		const retry = await migrateTrickplayStorage({ to: "global" });

		expect(retry.items).toEqual([{ mediaFileId, status: "moved", from: "sidecar", to: "global" }]);
		const rows = await mediaArtifactsRepository.findByMediaFileId(mediaFileId);
		expect(rows.every((row) => row.storageKey.startsWith("trickplay/global/"))).toBe(true);
	});
});

describe("reportTrickplayStorage and orphan cleanup", () => {
	test("counts generations, including the missing manifest", async () => {
		expect(await reportTrickplayStorage()).toMatchObject({ generations: 1, sidecar: 1, global: 0, withManifest: 1 });
	});

	test("orphan scan references directories whose artifacts sit past the first storage-key page", async () => {
		const pageRows = Array.from({ length: 505 }, (_, index) => {
			const suffix = String(index).padStart(4, "0");
			const pagePathKey = `${"0".repeat(60)}${suffix}`;

			return { id: `zz-page-${suffix}`, storageKey: `trickplay/global/00/${pagePathKey}/sprite` };
		});
		const insertValues = pageRows.map((row) => ({
			...row,
			stableKey: `stable-${row.id}`,
			mediaFileId,
			pluginId: CORE_ARTIFACTS_OWNER,
			kind: "trickplay" as const,
			contentType: "image/webp",
		}));
		for (let start = 0; start < insertValues.length; start += 100) {
			await db
				.client()
				.insert(schema.mediaArtifacts)
				.values(insertValues.slice(start, start + 100));
		}

		const referencedDirs = pageRows
			.slice(-5)
			.map((row) => join(serverConfig.paths.artifacts, "trickplay", "00", `${"0".repeat(60)}${row.id.slice("zz-page-".length)}`));
		const orphanDir = join(serverConfig.paths.artifacts, "zz-orphan-page-test");
		try {
			for (const directory of referencedDirs) {
				await mkdir(directory, { recursive: true });
				await writeFile(join(directory, "sprite.webp"), "referenced");
			}
			await mkdir(orphanDir, { recursive: true });
			await writeFile(join(orphanDir, "old.webp"), "orphan");

			const orphanPaths = (await findOrphanTrickplayDirectories()).map((orphan) => orphan.path);

			expect(orphanPaths).toContain(orphanDir);
			for (const directory of referencedDirs) expect(orphanPaths).not.toContain(directory);
		} finally {
			await rm(orphanDir, { recursive: true, force: true });
			for (const directory of referencedDirs) await rm(directory, { recursive: true, force: true });
		}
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
