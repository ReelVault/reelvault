import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, readdir, rm, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { systemSettingsStore } from "@/config/system-settings.store";
import { CORE_ARTIFACTS_OWNER } from "@/integrations/drizzle-orm/constants/media-artifacts.constants";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DetectedHwaccel } from "@/integrations/ffmpeg/capabilities/hwaccel.utils";
import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import { mediaArtifactsRepository } from "@/repositories/artifacts/media-artifacts.repository";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { trickplayRepository } from "@/repositories/trickplay/trickplay.repository";
import { mediaArtifactsService } from "@/services/artifacts/media-artifacts.service";
import { trickplayAdminService } from "@/services/trickplay/trickplay-admin.service";
import { resolveTrickplayStorageMode } from "@/services/trickplay/trickplay-storage.service";
import { storageHealthService } from "@/system/storage-health.service";
import { GIB } from "@/utils/bytes/bytes.utils";
import { DomainError } from "@/utils/errors/domain.errors";

import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { insertLibraryPaths } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { StorageBudgetTracker } from "./trickplay-budget.tracker";
import {
	computeTrickplayPathKey,
	parseTrickplayManifest,
	resolveTrickplayDirectory,
	TRICKPLAY_SIDECAR_DIR,
	trickplayManifestFileName,
} from "./trickplay-storage.utils";
import { TrickplayService, trickplayService } from "./trickplay.service";

// Media files, artifacts, budget settings and the stats cache run against the migrated test database,
// and the artifacts are real files under the test root. Stubbed: ffmpeg, a process boundary. The stub
// writes the output file named in the command, so the artifact store records real sprites.
const db = useTestDatabase();
const SPRITE_BYTES = 200;
const DURATION_SECONDS = 600;
const activeStubs: Array<{ restore(): void }> = [];
let ffmpegCommands: string[][] = [];

/** Every WebP target in a command — a batch command writes one per input seek. */
const FIRST_FRAMES_PATTERN = /frame_000[01]\.webp$/;
/** The first five tiles of a sprite: the outputs of its first extraction batch. */
const FIRST_BATCH_PATTERN = /frame_000[0-4]\.webp$/;

function webpOutputs(args: readonly string[]): string[] {
	return args.filter((arg) => arg.endsWith(".webp") && !arg.startsWith("-") && !arg.includes("%"));
}

beforeEach(async () => {
	await mediaArtifactsService.invalidateByteTotals();
	trickplayRepository.clearStatsCache();
	storageHealthService.reset();
	ffmpegCommands = [];
	activeStubs.push(
		stubMethod(ffMpegService, "runToCompletion", async (args: string[]) => {
			ffmpegCommands.push(args);
			const outputs = webpOutputs(args);
			if (outputs.length === 0) throw new Error("The ffmpeg command has no output path");
			for (const path of outputs) await Bun.write(path, new Uint8Array(SPRITE_BYTES));

			return { exitCode: 0, stderr: "" };
		}),
	);
});

afterEach(() => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	storageHealthService.reset();
	systemSettingsStore.deleteRuntimeValues(["trickplay.enabled", "trickplay.storageMode", "system.artifacts.coreMaxStorageGb"]);
	librariesRepository.clearStatsCache();
	setSystemTime();
});

async function ensureLibraryRoot(root: string, mediaFileId: string): Promise<void> {
	const existing = await db
		.client()
		.select({ id: schema.libraryPaths.id })
		.from(schema.libraryPaths)
		.where(eq(schema.libraryPaths.path, root));
	if (existing.length > 0) return;

	const [mediaFile] = await db
		.client()
		.select({ libraryId: schema.mediaFiles.libraryId })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.id, mediaFileId));
	if (!mediaFile) throw new Error("Expected a media file row");
	await insertLibraryPaths(db.client(), { libraryId: mediaFile.libraryId, stableKey: `test-root-${root}`, path: root });
}

async function seedMediaFile(name: string, duration: number | null): Promise<string> {
	const mediaFileId = await insertMovieMediaFile(db.client(), `/media/${name}.mkv`, `metadata-${name}`);
	await ensureLibraryRoot("/media", mediaFileId);
	await db.client().update(schema.mediaFiles).set({ duration }).where(eq(schema.mediaFiles.id, mediaFileId));

	return mediaFileId;
}

function storedArtifacts(mediaFileId: string) {
	return mediaArtifactsService.list(mediaFileId);
}

/** Stores a trickplay artifact of `bytes`: a small write, stretched with a sparse truncate so storage totals see the size without writing it. */
async function storeArtifactOfSize(mediaFileId: string, bytes: number): Promise<void> {
	const artifact = await mediaArtifactsService.write(CORE_ARTIFACTS_OWNER, {
		mediaFileId,
		kind: "trickplay",
		contentType: "image/webp",
		content: new Uint8Array(16),
	});
	const row = await mediaArtifactsRepository.findById(artifact.id);
	if (!row) throw new Error("Expected the artifact row to exist");

	await truncate(join(serverConfig.paths.artifacts, row.storageKey), bytes);
	await mediaArtifactsService.invalidateByteTotals();
}

async function cueTrack(mediaFileId: string): Promise<string> {
	const cueTrackArtifact = (await storedArtifacts(mediaFileId)).find((artifact) => artifact.contentType === "text/vtt");
	if (!cueTrackArtifact) throw new Error("Expected a cue track artifact");

	const found = await mediaArtifactsService.findFile(mediaFileId, cueTrackArtifact.id);
	if (!found) throw new Error("Expected the cue track file");

	return await found.file.text();
}

describe("trickplayService.generateForMediaFile cancellation", () => {
	test("leaves the previous artifacts untouched when the worker is already aborted", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		await trickplayService.generateForMediaFile(mediaFileId);
		const before = await storedArtifacts(mediaFileId);

		const controller = new AbortController();
		controller.abort();

		await expect(trickplayService.generateForMediaFile(mediaFileId, controller.signal)).rejects.toMatchObject({
			name: "CancellationError",
		});
		expect(await storedArtifacts(mediaFileId)).toEqual(before);
	});
});

describe("trickplayService.generateForMediaFile", () => {
	test("refuses to generate previews for a media path outside the active library roots", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/etc/passwd", "metadata-outside");
		await ensureLibraryRoot("/media", mediaFileId);
		await db.client().update(schema.mediaFiles).set({ duration: DURATION_SECONDS }).where(eq(schema.mediaFiles.id, mediaFileId));

		await expect(trickplayService.generateForMediaFile(mediaFileId)).rejects.toMatchObject({
			category: "not_found",
			code: "media_file.missing",
		});
		expect(ffmpegCommands).toEqual([]);
	});

	test("stores sprite sheets and a cue track for the file", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		// 600 s at a 10 s interval is 60 frames; 25 tiles fit a sprite, so 3 sprites.
		expect(result).toEqual({ mediaFileId, frames: 60, sprites: 3 });
		const artifacts = await storedArtifacts(mediaFileId);
		expect(artifacts.filter((artifact) => artifact.contentType === "image/webp")).toHaveLength(3);
		expect(artifacts.filter((artifact) => artifact.contentType === "text/vtt")).toHaveLength(1);
	});

	test("the cue track points each interval at its tile in its sprite", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		await trickplayService.generateForMediaFile(mediaFileId);

		const cues = (await cueTrack(mediaFileId)).split("\n\n").slice(1);
		expect(cues).toHaveLength(60);
		const [firstTiming, firstPayload] = (cues[0] ?? "").split("\n");
		expect(firstTiming).toBe("00:00:00.000 --> 00:00:10.000");
		expect(firstPayload).toEndWith("#xywh=0,0,320,180");
		const firstUrl = firstPayload?.split("#xywh=")[0];
		// Frame 5 is the second row of the first sprite; frame 25 starts the second sprite.
		expect(cues[5]?.split("\n")[1]).toEndWith("#xywh=0,180,320,180");
		expect(cues[25]?.split("\n")[1]).toEndWith("#xywh=0,0,320,180");
		expect(cues[25]?.split("\n")[1]?.split("#xywh=")[0]).not.toBe(firstUrl);
	});

	test("samples the middle of each interval", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);

		await trickplayService.generateForMediaFile(mediaFileId);

		// The grids render concurrently, so the first command is not necessarily
		// the first grid's — look the first frame of grid zero up by its output.
		const firstFrame = ffmpegCommands.find((command) =>
			webpOutputs(command).some((path) => path.includes("frames_0") && path.endsWith("frame_0000.webp")),
		);
		expect(firstFrame?.[firstFrame.indexOf("-ss") + 1]).toBe("5.000");
	});
});

describe("trickplayService.generateForMediaFile: sprites and budget", () => {
	test("renders the sprite grids concurrently", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		let inFlight = 0;
		let peakInFlight = 0;
		// The grid budget comes from the host's background cores, so a small box
		// would render one grid at a time. Pin it so the assertion is about the
		// service and not about the machine running the suite.
		activeStubs.push(stubMethod(systemResourcesService, "getTrickplayConcurrency", () => 2));
		// One frame at a time per grid: the assertion is about the two grids, not
		// about the host's frame budget.
		activeStubs.push(stubMethod(systemResourcesService, "getTrickplayFrameConcurrency", () => 1));
		activeStubs.push(
			stubMethod(ffMpegService, "runToCompletion", async (args: string[]) => {
				inFlight++;
				peakInFlight = Math.max(peakInFlight, inFlight);
				await Bun.sleep(5);
				inFlight--;
				for (const path of webpOutputs(args)) await Bun.write(path, new Uint8Array(SPRITE_BYTES));

				return { exitCode: 0, stderr: "" };
			}),
		);

		await trickplayService.generateForMediaFile(mediaFileId);

		// 600 s at a 10 s interval is 3 sprite grids; a budget of 2 renders two of them at once.
		expect(peakInFlight).toBe(2);
	});

	test("a regeneration replaces the previous sprites rather than adding to them", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		await trickplayService.generateForMediaFile(mediaFileId);
		const previousIds = (await storedArtifacts(mediaFileId)).map((artifact) => artifact.id);

		await trickplayService.generateForMediaFile(mediaFileId);

		const currentIds = (await storedArtifacts(mediaFileId)).map((artifact) => artifact.id);
		expect(currentIds).toHaveLength(4);
		const previous = new Set(previousIds);
		expect(currentIds.some((id) => previous.has(id))).toBe(false);
	});

	test("skips without deleting existing artifacts when core storage is over budget", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		const otherFileId = await seedMediaFile("other", DURATION_SECONDS);
		await trickplayService.generateForMediaFile(mediaFileId);
		const existingIds = (await storedArtifacts(mediaFileId)).map((artifact) => artifact.id).toSorted((a, b) => a.localeCompare(b));
		const commandsBefore = ffmpegCommands.length;
		// The budget is 1 GiB. Another file's artifact fills all of it, so this file's own bytes cannot make room.
		systemSettingsStore.setRuntimeValue("system.artifacts.coreMaxStorageGb", 1);
		await storeArtifactOfSize(otherFileId, GIB);

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		expect(result).toEqual({ mediaFileId, frames: 0, sprites: 0, skipped: "storage-budget" });
		expect((await storedArtifacts(mediaFileId)).map((artifact) => artifact.id).toSorted((a, b) => a.localeCompare(b))).toEqual(existingIds);
		expect(ffmpegCommands).toHaveLength(commandsBefore);
	});

	test("still regenerates when dropping this file's own artifacts fits the budget", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		systemSettingsStore.setRuntimeValue("system.artifacts.coreMaxStorageGb", 1);
		// This file's own previous sprites fill the budget, so regenerating them frees the room it needs.
		await storeArtifactOfSize(mediaFileId, GIB + 1);

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		expect(result).toEqual({ mediaFileId, frames: 60, sprites: 3 });
		expect(await storedArtifacts(mediaFileId)).toHaveLength(4);
	});
});

describe("trickplayService.generateForMediaFile: storage reuse", () => {
	test("adopts the previews on disk when a fresh database has no artifact rows", async () => {
		const mediaFileId = await seedMediaFile("adopt", DURATION_SECONDS);
		await db
			.client()
			.update(schema.mediaFiles)
			.set({ size: 1_000, sourceMtimeMs: 1_700_000_000_000 })
			.where(eq(schema.mediaFiles.id, mediaFileId));
		await trickplayService.generateForMediaFile(mediaFileId);
		const artifactIds = (await storedArtifacts(mediaFileId)).map((artifact) => artifact.id).toSorted();
		await mediaArtifactsRepository.delete({ ids: artifactIds });
		await mediaArtifactsService.invalidateByteTotals();
		const ffmpegBefore = ffmpegCommands.length;

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		expect(result).toEqual({ mediaFileId, frames: 60, sprites: 3, reused: true });
		expect(ffmpegCommands).toHaveLength(ffmpegBefore);
		expect((await storedArtifacts(mediaFileId)).map((artifact) => artifact.id).toSorted()).toEqual(artifactIds);
	});

	test("regenerates when the video changed since the previews were written", async () => {
		const mediaFileId = await seedMediaFile("changed", DURATION_SECONDS);
		await db
			.client()
			.update(schema.mediaFiles)
			.set({ size: 1_000, sourceMtimeMs: 1_700_000_000_000 })
			.where(eq(schema.mediaFiles.id, mediaFileId));
		await trickplayService.generateForMediaFile(mediaFileId);
		const previousIds = (await storedArtifacts(mediaFileId)).map((artifact) => artifact.id);
		await mediaArtifactsRepository.delete({ ids: previousIds });
		await mediaArtifactsService.invalidateByteTotals();
		await db
			.client()
			.update(schema.mediaFiles)
			.set({ size: 2_000, sourceMtimeMs: 1_700_000_000_001 })
			.where(eq(schema.mediaFiles.id, mediaFileId));

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		expect(result).toEqual({ mediaFileId, frames: 60, sprites: 3 });
		const current = new Set((await storedArtifacts(mediaFileId)).map((artifact) => artifact.id));
		expect(previousIds.some((id) => current.has(id))).toBe(false);
	});

	test("writes the previews next to the video when the library overrides the storage mode", async () => {
		const libraryRoot = await mkdtemp(join(tmpdir(), "rv-trickplay-"));
		let libraryId = "";
		try {
			const mediaFileId = await insertMovieMediaFile(db.client(), join(libraryRoot, "movie.mkv"), "meta-sidecar");
			await db.client().update(schema.mediaFiles).set({ duration: DURATION_SECONDS }).where(eq(schema.mediaFiles.id, mediaFileId));
			const [row] = await db
				.client()
				.select({ libraryId: schema.mediaFiles.libraryId })
				.from(schema.mediaFiles)
				.where(eq(schema.mediaFiles.id, mediaFileId));
			await db
				.client()
				.update(schema.libraries)
				.set({ trickplayStorageMode: "sidecar" })
				.where(eq(schema.libraries.id, row?.libraryId ?? ""));
			libraryId = row?.libraryId ?? "";
			await insertLibraryPaths(db.client(), { libraryId, stableKey: `test-root-${libraryRoot}`, path: libraryRoot });
			librariesRepository.clearStatsCache();
			expect(await resolveTrickplayStorageMode(libraryId, join(libraryRoot, "movie.mkv"))).toBe("sidecar");

			const result = await trickplayService.generateForMediaFile(mediaFileId);
			expect(result).toEqual({ mediaFileId, frames: 60, sprites: 3 });

			const artifacts = await storedArtifacts(mediaFileId);
			const firstRow = await mediaArtifactsRepository.findById(artifacts[0]?.id ?? "");
			expect(firstRow?.storageKey.startsWith("trickplay/sidecar/")).toBe(true);
			const sidecarFiles = await readdir(join(libraryRoot, TRICKPLAY_SIDECAR_DIR));
			expect(sidecarFiles.toSorted()).toEqual(
				[
					...artifacts.map((artifact) => artifact.id),
					trickplayManifestFileName(computeTrickplayPathKey(join(libraryRoot, "movie.mkv"))),
				].toSorted(),
			);
			for (const artifact of artifacts) {
				const served = await mediaArtifactsService.findFile(mediaFileId, artifact.id);
				expect(served?.artifact.contentType).toBe(artifact.contentType);
			}
		} finally {
			await db.client().update(schema.libraries).set({ trickplayStorageMode: null }).where(eq(schema.libraries.id, libraryId));
			librariesRepository.clearStatsCache();
			await rm(libraryRoot, { recursive: true, force: true });
		}
	});
});

describe("trickplayService.generateForMediaFile: failures and skips", () => {
	test("a failed regeneration keeps the previous previews", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		await trickplayService.generateForMediaFile(mediaFileId);
		const previous = await storedArtifacts(mediaFileId);
		// Every tile command fails. The new generation must not take the old one
		// down with it: playback keeps the previews it already had.
		activeStubs.push(
			stubMethod(ffMpegService, "runToCompletion", async (args: string[]) => {
				const outputPath = args.at(-1);
				if (!outputPath) throw new Error("The ffmpeg command has no output path");
				if (args.some((arg) => arg.startsWith("tile=layout="))) return { exitCode: 1, stderr: "assembly failure" };

				await Bun.write(outputPath, new Uint8Array(SPRITE_BYTES));

				return { exitCode: 0, stderr: "" };
			}),
		);

		await expect(trickplayService.generateForMediaFile(mediaFileId)).rejects.toMatchObject({
			code: "trickplay_extraction_failed",
		});
		expect(await storedArtifacts(mediaFileId)).toEqual(previous);
	});

	test("a core regeneration leaves plugin trickplay artifacts untouched", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		await trickplayService.generateForMediaFile(mediaFileId);
		const pluginArtifact = await mediaArtifactsService.write("org.example.trickplay", {
			mediaFileId,
			kind: "trickplay",
			contentType: "image/webp",
			content: new Uint8Array(16),
		});

		await trickplayService.generateForMediaFile(mediaFileId);

		const artifactIds = (await storedArtifacts(mediaFileId)).map((artifact) => artifact.id);
		expect(artifactIds).toContain(pluginArtifact.id);
	});

	test("a file whose storage is blocked is skipped without starting ffmpeg", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		storageHealthService.recordFailure("/media/movie.mkv", "frame_timeout");
		storageHealthService.recordFailure("/media/movie.mkv", "frame_timeout");

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		expect(result).toEqual({ mediaFileId, frames: 0, sprites: 0, skipped: "storage-degraded" });
		expect(ffmpegCommands).toEqual([]);
	});

	test("replaces an unreadable frame with a placeholder instead of failing the sprite", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		let failedFrameCalls = 0;
		activeStubs.push(
			stubMethod(ffMpegService, "runToCompletion", async (args: string[]) => {
				const outputs = webpOutputs(args);
				if (outputs.length === 0) throw new Error("The ffmpeg command has no output path");
				const isPlaceholder = args.includes("lavfi");
				const unreadable = outputs.filter((path) => path.includes("frames_0") && path.endsWith("frame_0000.webp"));
				if (!isPlaceholder && unreadable.length > 0 && failedFrameCalls < 2) {
					failedFrameCalls++;
					for (const path of outputs) {
						if (!unreadable.includes(path)) await Bun.write(path, new Uint8Array(SPRITE_BYTES));
					}

					return { exitCode: 1, stderr: "unreadable frame" };
				}

				for (const path of outputs) await Bun.write(path, new Uint8Array(SPRITE_BYTES));

				return { exitCode: 0, stderr: "" };
			}),
		);

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		expect(result).toEqual({ mediaFileId, frames: 60, sprites: 3 });
		expect(failedFrameCalls).toBe(2);
	});

	test("rejects an empty sprite instead of storing a zero-byte artifact", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		activeStubs.push(
			stubMethod(ffMpegService, "runToCompletion", async (args: string[]) => {
				const outputPath = args.at(-1);
				if (!outputPath) throw new Error("The ffmpeg command has no output path");
				const isTile = args.some((arg) => arg.startsWith("tile=layout="));
				await Bun.write(outputPath, new Uint8Array(isTile ? 0 : SPRITE_BYTES));

				return { exitCode: 0, stderr: "" };
			}),
		);

		await expect(trickplayService.generateForMediaFile(mediaFileId)).rejects.toMatchObject({ code: "trickplay_empty_sprite" });
		expect(await storedArtifacts(mediaFileId)).toEqual([]);
	});
});

describe("trickplayService.generateForMediaFile: storage failure classification", () => {
	test.each([
		["a decode error", "Invalid data found when processing input", false],
		["a storage read error", "pipe:0: Input/output error", true],
	])("%s on a frame is recorded as a storage failure: %s", async (_name, stderr, recorded) => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		const failures: string[] = [];
		activeStubs.push(
			stubMethod(storageHealthService, "recordFailure", (_path: string, reason: string) => {
				failures.push(reason);
			}),
		);
		activeStubs.push(
			stubMethod(ffMpegService, "runToCompletion", async (args: string[]) => {
				const outputs = webpOutputs(args);
				if (outputs.length === 0) throw new Error("The ffmpeg command has no output path");
				const isPlaceholder = args.includes("lavfi");
				const unreadable = outputs.filter((path) => FIRST_FRAMES_PATTERN.test(path));
				if (!isPlaceholder && unreadable.length > 0) {
					for (const path of outputs) {
						if (!unreadable.includes(path)) await Bun.write(path, new Uint8Array(SPRITE_BYTES));
					}

					return { exitCode: 1, stderr };
				}

				for (const path of outputs) await Bun.write(path, new Uint8Array(SPRITE_BYTES));

				return { exitCode: 0, stderr: "" };
			}),
		);

		await trickplayService.generateForMediaFile(mediaFileId);

		expect(failures.includes("io_error")).toBe(recorded);
		expect(failures.includes("frame_error")).toBe(false);
	});
});

describe("trickplayService.generateForMediaFile: skips", () => {
	test("a budget refusal in the middle of generation skips the file instead of failing it", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		const otherFileId = await seedMediaFile("other", DURATION_SECONDS);
		// Just under the budget: the pre-check passes, but the first sprite pushes the total over it.
		systemSettingsStore.setRuntimeValue("system.artifacts.coreMaxStorageGb", 1);
		await storeArtifactOfSize(otherFileId, GIB - SPRITE_BYTES / 2);

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		expect(result).toEqual({ mediaFileId, frames: 0, sprites: 0, skipped: "storage-budget" });
		expect(await storedArtifacts(mediaFileId)).toEqual([]);
	});

	test("skips a file without duration and runs no extraction", async () => {
		const mediaFileId = await seedMediaFile("silent", null);

		await expect(trickplayService.generateForMediaFile(mediaFileId)).resolves.toEqual({
			mediaFileId,
			frames: 0,
			sprites: 0,
			skipped: "no-duration",
		});
		expect(ffmpegCommands).toEqual([]);
	});

	test("skips and stores nothing when trickplay is switched off", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		systemSettingsStore.setRuntimeValue("trickplay.enabled", false);

		await expect(trickplayService.generateForMediaFile(mediaFileId)).resolves.toEqual({
			mediaFileId,
			frames: 0,
			sprites: 0,
			skipped: "disabled",
		});
		expect(ffmpegCommands).toEqual([]);
	});

	test("refuses a media file that is not in the library", async () => {
		await expect(trickplayService.generateForMediaFile("missing")).rejects.toMatchObject({ code: "media_file_not_found" });
	});
});

describe("trickplayService.generateForMediaFile: write-as-rendered", () => {
	test("stores each sprite before rendering the next grid", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		activeStubs.push(stubMethod(systemResourcesService, "getTrickplayConcurrency", () => 1));
		activeStubs.push(stubMethod(systemResourcesService, "getTrickplayFrameConcurrency", () => 1));
		let webpArtifactsWhenSecondSpriteRendered = -1;
		activeStubs.push(
			stubMethod(ffMpegService, "runToCompletion", async (args: string[]) => {
				const outputs = webpOutputs(args);
				const isTile = args.some((arg) => arg.startsWith("tile=layout="));
				if (isTile && outputs[0]?.endsWith("sprite_1.webp")) {
					webpArtifactsWhenSecondSpriteRendered = (await storedArtifacts(mediaFileId)).filter(
						(artifact) => artifact.contentType === "image/webp",
					).length;
				}
				for (const path of outputs) await Bun.write(path, new Uint8Array(SPRITE_BYTES));

				return { exitCode: 0, stderr: "" };
			}),
		);

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		expect(result).toEqual({ mediaFileId, frames: 60, sprites: 3 });
		// One grid at a time: the second grid renders only after the first
		// sprite's artifact row exists (the barrier shape would count zero).
		expect(webpArtifactsWhenSecondSpriteRendered).toBe(1);
		const artifacts = await storedArtifacts(mediaFileId);
		expect(artifacts.filter((artifact) => artifact.contentType === "image/webp")).toHaveLength(3);
		expect(artifacts.filter((artifact) => artifact.contentType === "text/vtt")).toHaveLength(1);
	});

	test("writes the manifest artifacts in sprite order even when a later sprite finishes first", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		activeStubs.push(stubMethod(systemResourcesService, "getTrickplayConcurrency", () => 3));
		activeStubs.push(stubMethod(systemResourcesService, "getTrickplayFrameConcurrency", () => 1));
		activeStubs.push(
			stubMethod(ffMpegService, "runToCompletion", async (args: string[]) => {
				const outputs = webpOutputs(args);
				const isTile = args.some((arg) => arg.startsWith("tile=layout="));
				if (isTile && outputs[0]?.endsWith("sprite_0.webp")) await Bun.sleep(100);
				for (const path of outputs) await Bun.write(path, new Uint8Array(SPRITE_BYTES));

				return { exitCode: 0, stderr: "" };
			}),
		);

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		expect(result).toEqual({ mediaFileId, frames: 60, sprites: 3 });
		const spriteIds = [
			...new Set(
				[...(await cueTrack(mediaFileId)).matchAll(/\/artifacts\/([0-9a-f-]+)/g)].flatMap((match) => (match[1] ? [match[1]] : [])),
			),
		];
		expect(spriteIds).toHaveLength(3);
		const cueArtifact = (await storedArtifacts(mediaFileId)).find((artifact) => artifact.contentType === "text/vtt");
		if (!cueArtifact) throw new Error("Expected a cue track artifact");
		const cueTrackId = cueArtifact.id;
		const pathKey = computeTrickplayPathKey("/media/movie.mkv");
		const manifestPath = join(resolveTrickplayDirectory("global", "/media/movie.mkv", pathKey), trickplayManifestFileName(pathKey));
		const manifest = parseTrickplayManifest(await Bun.file(manifestPath).text());
		expect(manifest?.artifacts.map((artifact) => artifact.id)).toEqual([...spriteIds, cueTrackId]);
	});
});

describe("trickplayService.generateForMediaFile: write-as-rendered failures", () => {
	test("a failed sprite write keeps the previous generation and removes the partial sprite", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		await trickplayService.generateForMediaFile(mediaFileId);
		const previousIds = (await storedArtifacts(mediaFileId)).map((artifact) => artifact.id).toSorted();
		expect(previousIds).toHaveLength(4);

		activeStubs.push(stubMethod(systemResourcesService, "getTrickplayConcurrency", () => 1));
		activeStubs.push(stubMethod(systemResourcesService, "getTrickplayFrameConcurrency", () => 1));
		const realWrite = mediaArtifactsService.write.bind(mediaArtifactsService);
		let webpWrites = 0;
		activeStubs.push(
			stubMethod(mediaArtifactsService, "write", async (...args: Parameters<typeof mediaArtifactsService.write>) => {
				if (args[1].contentType === "image/webp") {
					webpWrites++;
					if (webpWrites === 2) {
						throw new DomainError("validation", "stub sprite write failed", { code: "artifact.too_large" });
					}
				}

				return await realWrite(...args);
			}),
		);

		await expect(trickplayService.generateForMediaFile(mediaFileId)).rejects.toMatchObject({
			category: "validation",
			code: "artifact.too_large",
		});
		expect((await storedArtifacts(mediaFileId)).map((artifact) => artifact.id).toSorted()).toEqual(previousIds);
	});

	test("leaves no artifacts when cancelled after the first sprite renders", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		activeStubs.push(stubMethod(systemResourcesService, "getTrickplayConcurrency", () => 1));
		activeStubs.push(stubMethod(systemResourcesService, "getTrickplayFrameConcurrency", () => 1));
		const controller = new AbortController();
		activeStubs.push(
			stubMethod(ffMpegService, "runToCompletion", async (args: string[]) => {
				const outputs = webpOutputs(args);
				const isTile = args.some((arg) => arg.startsWith("tile=layout="));
				for (const path of outputs) await Bun.write(path, new Uint8Array(SPRITE_BYTES));
				if (isTile && outputs[0]?.endsWith("sprite_0.webp")) controller.abort();

				return { exitCode: 0, stderr: "" };
			}),
		);

		await expect(trickplayService.generateForMediaFile(mediaFileId, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
		expect(await storedArtifacts(mediaFileId)).toEqual([]);
	});
});

describe("trickplayService.generateForMediaFile: write-as-rendered cleanup", () => {
	test("a sibling sprite write in flight when a grid fails does not resurrect a cleaned artifact", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		await trickplayService.generateForMediaFile(mediaFileId);
		const previousIds = (await storedArtifacts(mediaFileId)).map((artifact) => artifact.id).toSorted();

		activeStubs.push(stubMethod(systemResourcesService, "getTrickplayConcurrency", () => 2));
		activeStubs.push(stubMethod(systemResourcesService, "getTrickplayFrameConcurrency", () => 1));
		const realWrite = mediaArtifactsService.write.bind(mediaArtifactsService);
		let webpWrites = 0;
		activeStubs.push(
			stubMethod(mediaArtifactsService, "write", async (...args: Parameters<typeof mediaArtifactsService.write>) => {
				if (args[1].contentType === "image/webp") {
					webpWrites++;
					// Hold the first sprite write open while the sprite 0 tile fails. Capture
					// its bytes now: the temp sprite is deleted when generation settles,
					// before a held write would otherwise read it.
					if (webpWrites === 1) {
						const artifact = args[1];
						const content =
							artifact.content instanceof Uint8Array ? artifact.content : new Uint8Array(await artifact.content.arrayBuffer());
						await Bun.sleep(200);

						return await realWrite(args[0], { ...artifact, content }, args[2]);
					}
				}

				return await realWrite(...args);
			}),
		);
		activeStubs.push(
			stubMethod(ffMpegService, "runToCompletion", async (args: string[]) => {
				const outputs = webpOutputs(args);
				const isTile = args.some((arg) => arg.startsWith("tile=layout="));
				if (isTile && outputs[0]?.endsWith("sprite_0.webp")) {
					await Bun.sleep(50);

					return { exitCode: 1, stderr: "assembly failure" };
				}
				for (const path of outputs) await Bun.write(path, new Uint8Array(SPRITE_BYTES));

				return { exitCode: 0, stderr: "" };
			}),
		);

		await expect(trickplayService.generateForMediaFile(mediaFileId)).rejects.toMatchObject({ code: "trickplay_extraction_failed" });
		// Past the held 200 ms write: a late insert would show up here.
		await Bun.sleep(300);
		expect((await storedArtifacts(mediaFileId)).map((artifact) => artifact.id).toSorted()).toEqual(previousIds);
	});
});

describe("trickplayAdminService.stats", () => {
	test("returns coverage counts, stored bytes and the configured budget", async () => {
		const withPreviews = await seedMediaFile("with", DURATION_SECONDS);
		await seedMediaFile("without", DURATION_SECONDS);
		await seedMediaFile("unknown-length", null);
		await trickplayService.generateForMediaFile(withPreviews);
		systemSettingsStore.setRuntimeValue("system.artifacts.coreMaxStorageGb", 2);

		const stats = await trickplayAdminService.stats();

		// A file without a duration is not part of the catalog total.
		expect(stats).toMatchObject({ total: 2, withTrickplay: 1, missingTrickplay: 1, storageBudgetBytes: 2 * GIB });
		expect(await storedArtifacts(withPreviews)).toHaveLength(4);
		// One generated VTT (9085 bytes) plus three 200-byte sprites from the ffmpeg stub.
		expect(stats.storageBytes).toBe(9685);
	});
});

describe("trickplayAdminService.deletePreviews", () => {
	test("a dry run counts the previews without removing them", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		await trickplayService.generateForMediaFile(mediaFileId);

		await expect(trickplayAdminService.deletePreviews([mediaFileId], { dryRun: true })).resolves.toEqual({ mediaFiles: 1, artifacts: 4 });
		expect(await storedArtifacts(mediaFileId)).toHaveLength(4);
	});

	test("removes a file's previews once even when it is named twice, and the stats follow", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		await trickplayService.generateForMediaFile(mediaFileId);
		// Read the stats first so the cached counts exist; the deletion must clear them.
		expect((await trickplayAdminService.stats()).withTrickplay).toBe(1);

		await expect(trickplayAdminService.deletePreviews([mediaFileId, mediaFileId])).resolves.toEqual({ mediaFiles: 1, artifacts: 4 });
		expect(await storedArtifacts(mediaFileId)).toEqual([]);
		expect((await trickplayAdminService.stats()).withTrickplay).toBe(0);
	});

	test("a file without previews, or an unknown id, counts as nothing removed", async () => {
		const withoutPreviews = await seedMediaFile("without", DURATION_SECONDS);

		await expect(trickplayAdminService.deletePreviews(["missing", withoutPreviews])).resolves.toEqual({ mediaFiles: 0, artifacts: 0 });
	});
});

const PLACEHOLDER_BYTES = new Uint8Array([0x50, 0x4c, 0x48, 0x00, 0xff]);

interface FakeFfmpeg {
	spawns: string[][];
	frameBytes: Map<string, Uint8Array>;
	placeholderSpawns: number;
	attempts: Map<string, number>;
}

async function fakePlaceholderCommand(fake: FakeFfmpeg, args: readonly string[]): Promise<void> {
	fake.placeholderSpawns++;
	const placeholderPath = webpOutputs(args)[0];
	if (!placeholderPath) throw new Error("The placeholder command has no output path");

	await Bun.write(placeholderPath, PLACEHOLDER_BYTES);
	fake.frameBytes.set(placeholderPath, new Uint8Array(PLACEHOLDER_BYTES));
}

/** Records the frames of this sprite only; its scratch dir lives until the tile command returns. */
async function fakeTileCommand(fake: FakeFfmpeg, args: readonly string[]): Promise<void> {
	const spritePath = args.at(-1);
	const inputIndex = args.indexOf("-i");
	if (inputIndex === -1) throw new Error("The tile command has no frame input");
	const framesPattern = args[inputIndex + 1];
	if (!(spritePath?.endsWith(".webp") && framesPattern)) throw new Error("The tile command has no frame input or output path");
	const framesDir = framesPattern.slice(0, framesPattern.lastIndexOf("/"));
	for (const name of await readdir(framesDir)) {
		if (!name.endsWith(".webp")) continue;

		const path = join(framesDir, name);
		fake.frameBytes.set(path, new Uint8Array(await Bun.file(path).arrayBuffer()));
	}
	await Bun.write(spritePath, new Uint8Array(SPRITE_BYTES));
}

async function fakeFrameCommand(
	fake: FakeFfmpeg,
	args: readonly string[],
	unreadable: readonly string[],
	failOnce: readonly string[],
	stderr: string,
) {
	const outputs = webpOutputs(args);
	// Attempts are counted synchronously, before any await, so concurrent spawns cannot share a count.
	for (const path of outputs) fake.attempts.set(path, (fake.attempts.get(path) ?? 0) + 1);
	const missing = outputs.filter(
		(path) =>
			unreadable.some((suffix) => path.endsWith(suffix)) ||
			(failOnce.some((suffix) => path.endsWith(suffix)) && fake.attempts.get(path) === 1),
	);
	for (const path of outputs) {
		if (missing.includes(path)) continue;

		await Bun.write(path, new Uint8Array(SPRITE_BYTES));
		fake.frameBytes.set(path, new Uint8Array(SPRITE_BYTES));
	}

	return { exitCode: missing.length === 0 ? 0 : 1, stderr: missing.length === 0 ? "" : stderr };
}

/** Writes every output a command names, recording placeholder and tile reads. */
function installFakeFfmpeg(unreadable: readonly string[], failOnce: readonly string[] = [], stderr = "unreadable frame"): FakeFfmpeg {
	const fake: FakeFfmpeg = { spawns: [], frameBytes: new Map(), placeholderSpawns: 0, attempts: new Map() };
	activeStubs.push(
		stubMethod(ffMpegService, "runToCompletion", async (args: string[]) => {
			fake.spawns.push(args);
			if (webpOutputs(args).length === 0) throw new Error("The ffmpeg command has no output path");
			if (args.includes("lavfi")) {
				await fakePlaceholderCommand(fake, args);

				return { exitCode: 0, stderr: "" };
			}
			if (args.some((arg) => arg.startsWith("tile=layout="))) {
				await fakeTileCommand(fake, args);

				return { exitCode: 0, stderr: "" };
			}

			return await fakeFrameCommand(fake, args, unreadable, failOnce, stderr);
		}),
	);

	return fake;
}

function bytesAt(fake: FakeFfmpeg, suffix: string): Uint8Array | undefined {
	return [...fake.frameBytes].find(([path]) => path.endsWith(suffix))?.[1];
}

describe("trickplayService.generateForMediaFile: batched extraction", () => {
	test("spawns one ffmpeg per five frames with five outputs instead of one per frame", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		const fake = installFakeFfmpeg([]);

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		const batches = fake.spawns.filter((args) => args.includes("-map"));
		// 600 s at a 10 s interval is 60 cues: 25 + 25 + 10 real frames are
		// staged, so 12 batches of five, plus three tiles.
		expect(batches).toHaveLength(12);
		expect(batches.flatMap(webpOutputs)).toHaveLength(60);
		expect(fake.spawns).toHaveLength(15);
		expect(fake.placeholderSpawns).toBe(0);
		expect(result).toEqual({ mediaFileId, frames: 60, sprites: 3 });
	});

	test.each([
		["a one-frame file", 10, 1, ["tile=layout=5x5"], [1]],
		["frames filling exactly one row", 50, 5, ["tile=layout=5x5"], [5]],
		["an incomplete last row", 70, 7, ["tile=layout=5x5"], [5, 2]],
		["an incomplete last sprite", 300, 30, ["tile=layout=5x5", "tile=layout=5x5"], [5, 5, 5, 5, 5, 5]],
	])("sprite grids for %s keep the full grid from copied filler frames", async (_label, duration, frames, layouts, batchSizes) => {
		const mediaFileId = await seedMediaFile(`grid-${frames}`, duration);
		const fake = installFakeFfmpeg([]);

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		const batches = fake.spawns.filter((args) => args.includes("-map"));
		expect(batches.flatMap(webpOutputs)).toHaveLength(frames);
		expect(batches.map((args) => webpOutputs(args).length).toSorted((a, b) => b - a)).toEqual(batchSizes);
		const tileLayouts = fake.spawns
			.filter((args) => args.some((arg) => arg.startsWith("tile=layout=")))
			.map((args) => args.find((arg) => arg.startsWith("tile=layout=")))
			.toSorted((a, b) => (a ?? "").localeCompare(b ?? ""));
		expect(tileLayouts).toEqual(layouts);
		// The last sprite's final slot holds a copy of its last real frame, staged without a decode.
		expect(bytesAt(fake, `frames_${Math.floor((frames - 1) / 25)}/frame_0024.webp`)).toEqual(new Uint8Array(SPRITE_BYTES));
		expect(result).toEqual({ mediaFileId, frames, sprites: layouts.length });
		expect((await cueTrack(mediaFileId)).split("\n\n").slice(1)).toHaveLength(frames);
	});

	test("copies the placeholder into the uncued slots when the last frame of an incomplete sprite is unreadable", async () => {
		const mediaFileId = await seedMediaFile("filler-placeholder", 70);
		const fake = installFakeFfmpeg([join("frames_0", "frame_0006.webp")]);

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		expect(result).toEqual({ mediaFileId, frames: 7, sprites: 1 });
		expect(bytesAt(fake, "frames_0/frame_0006.webp")).toEqual(PLACEHOLDER_BYTES);
		expect(bytesAt(fake, "frames_0/frame_0024.webp")).toEqual(PLACEHOLDER_BYTES);
	});

	test("keeps the four readable frames when one output in a batch is unreadable", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		const fake = installFakeFfmpeg([join("frames_0", "frame_0000.webp")]);

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		expect(result).toEqual({ mediaFileId, frames: 60, sprites: 3 });
		const retries = fake.spawns.filter(
			(args) =>
				args.filter((arg) => arg === "-i").length === 1 && !args.includes("lavfi") && !args.some((arg) => arg.startsWith("tile=layout=")),
		);
		expect(retries).toHaveLength(1);
		expect(bytesAt(fake, "frames_0/frame_0000.webp")).toEqual(PLACEHOLDER_BYTES);
		for (const name of ["frame_0001", "frame_0002", "frame_0003", "frame_0004"]) {
			expect(bytesAt(fake, `frames_0/${name}.webp`)).toEqual(new Uint8Array(SPRITE_BYTES));
		}
	});
});

describe("trickplayService.generateForMediaFile: batched retry of failed frames", () => {
	test("retries one failed frame with one batched spawn and stores its real frame", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		const fake = installFakeFfmpeg([], [join("frames_0", "frame_0000.webp")]);

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		expect(result).toEqual({ mediaFileId, frames: 60, sprites: 3 });
		// 12 initial batches, one batched retry for the single failed frame, three tiles.
		expect(fake.spawns).toHaveLength(16);
		expect(fake.spawns.filter((args) => args.includes("-map"))).toHaveLength(13);
		expect(bytesAt(fake, "frames_0/frame_0000.webp")).toEqual(new Uint8Array(SPRITE_BYTES));
		expect(fake.placeholderSpawns).toBe(0);
	});

	test("retries five failed frames with one batched spawn instead of five single-frame spawns", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		const fake = installFakeFfmpeg(
			[],
			[
				join("frames_0", "frame_0000.webp"),
				join("frames_0", "frame_0001.webp"),
				join("frames_0", "frame_0002.webp"),
				join("frames_0", "frame_0003.webp"),
				join("frames_0", "frame_0004.webp"),
			],
		);

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		expect(result).toEqual({ mediaFileId, frames: 60, sprites: 3 });
		// 12 initial batches, one batched retry carrying all five failed outputs, three tiles.
		expect(fake.spawns).toHaveLength(16);
		const retries = fake.spawns.filter((args) => args.includes("-map"));
		expect(retries).toHaveLength(13);
		// The failed batch's five outputs are carried by exactly two batch spawns: its first read and its one retry.
		const batchCarryingFailedFrame = fake.spawns.filter((args) => {
			const outputs = webpOutputs(args);
			return outputs.length === 5 && outputs.every((path) => path.includes("frames_0") && FIRST_BATCH_PATTERN.test(path));
		});
		expect(batchCarryingFailedFrame).toHaveLength(2);
		for (const name of ["frame_0000", "frame_0001", "frame_0002", "frame_0003", "frame_0004"]) {
			expect(bytesAt(fake, `frames_0/${name}.webp`)).toEqual(new Uint8Array(SPRITE_BYTES));
		}
		expect(fake.placeholderSpawns).toBe(0);
	});

	test("stores the retried frame and a placeholder in one retry spawn when a batch mixes both outcomes", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		const fake = installFakeFfmpeg([join("frames_0", "frame_0000.webp")], [join("frames_0", "frame_0001.webp")]);

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		expect(result).toEqual({ mediaFileId, frames: 60, sprites: 3 });
		// 12 initial batches, one batched retry for the two failed outputs, three tiles, one placeholder render.
		expect(fake.spawns).toHaveLength(17);
		expect(bytesAt(fake, "frames_0/frame_0000.webp")).toEqual(PLACEHOLDER_BYTES);
		for (const name of ["frame_0001", "frame_0002", "frame_0003", "frame_0004"]) {
			expect(bytesAt(fake, `frames_0/${name}.webp`)).toEqual(new Uint8Array(SPRITE_BYTES));
		}
		expect(fake.placeholderSpawns).toBe(1);
	});

	test("records no storage failure for a systematically undecodable frame", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		const failures: string[] = [];
		activeStubs.push(
			stubMethod(storageHealthService, "recordFailure", (_path: string, reason: string) => {
				failures.push(reason);
			}),
		);
		const fake = installFakeFfmpeg([join("frames_0", "frame_0002.webp")]);

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		expect(result).toEqual({ mediaFileId, frames: 60, sprites: 3 });
		expect(bytesAt(fake, "frames_0/frame_0002.webp")).toEqual(PLACEHOLDER_BYTES);
		expect(bytesAt(fake, "frames_0/frame_0001.webp")).toEqual(new Uint8Array(SPRITE_BYTES));
		expect(failures).toEqual([]);
	});
});

describe("trickplayService.generateForMediaFile: batched retry outcomes", () => {
	test("records one io_error per frame that a storage read error still fails after the batched retry", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		const failures: string[] = [];
		activeStubs.push(
			stubMethod(storageHealthService, "recordFailure", (_path: string, reason: string) => {
				failures.push(reason);
			}),
		);
		const fake = installFakeFfmpeg(
			[join("frames_0", "frame_0000.webp"), join("frames_0", "frame_0001.webp")],
			[],
			"pipe:0: Input/output error",
		);

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		expect(result).toEqual({ mediaFileId, frames: 60, sprites: 3 });
		expect([bytesAt(fake, "frames_0/frame_0000.webp"), bytesAt(fake, "frames_0/frame_0001.webp")]).toEqual([
			PLACEHOLDER_BYTES,
			PLACEHOLDER_BYTES,
		]);
		expect(failures.toSorted()).toEqual(["io_error", "io_error"]);
	});

	test("retries every staged frame that failed once with one batched spawn per batch", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		// Every frame output ends in .webp: all 60 staged frames fail their first attempt.
		const fake = installFakeFfmpeg([], [".webp"], "unreadable frame");

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		expect(result).toEqual({ mediaFileId, frames: 60, sprites: 3 });
		// 12 initial batches, 12 batched retries (one per batch of five), three tiles.
		expect(fake.spawns).toHaveLength(27);
		expect(fake.spawns.filter((args) => args.includes("-map"))).toHaveLength(24);
		expect(fake.placeholderSpawns).toBe(0);
		for (const name of ["frames_0/frame_0000.webp", "frames_0/frame_0024.webp", "frames_2/frame_0009.webp"]) {
			expect(bytesAt(fake, name)).toEqual(new Uint8Array(SPRITE_BYTES));
		}
	});

	test("fails with no usable frames when every frame of the first sprite is unreadable after its batched retry", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		// One grid and one batch at a time, so the abort after the first sprite settles the spawn count.
		activeStubs.push(stubMethod(systemResourcesService, "getTrickplayConcurrency", () => 1));
		activeStubs.push(stubMethod(systemResourcesService, "getTrickplayFrameConcurrency", () => 1));
		const failures: string[] = [];
		activeStubs.push(
			stubMethod(storageHealthService, "recordFailure", (_path: string, reason: string) => {
				failures.push(reason);
			}),
		);
		// Every frame output ends in .webp: no frame is ever written.
		const fake = installFakeFfmpeg([".webp"]);

		await expect(trickplayService.generateForMediaFile(mediaFileId)).rejects.toMatchObject({ code: "trickplay_no_frames" });

		expect(await storedArtifacts(mediaFileId)).toEqual([]);
		// First sprite only: five batches, each one initial spawn and one batched retry, plus one shared placeholder render.
		expect(fake.spawns).toHaveLength(11);
		expect(fake.spawns.filter((args) => args.includes("-map"))).toHaveLength(10);
		expect(fake.placeholderSpawns).toBe(1);
		expect(failures).toEqual(["frame_error"]);
	});
});

describe("trickplayService.generateForMediaFile: placeholder reuse and output parity", () => {
	test("copies one rendered placeholder to every failed frame", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		const fake = installFakeFfmpeg([join("frames_0", "frame_0000.webp"), join("frames_1", "frame_0007.webp")]);

		await trickplayService.generateForMediaFile(mediaFileId);

		expect([bytesAt(fake, "frames_0/frame_0000.webp"), bytesAt(fake, "frames_1/frame_0007.webp")]).toEqual([
			PLACEHOLDER_BYTES,
			PLACEHOLDER_BYTES,
		]);
		expect(fake.placeholderSpawns).toBe(1);
	});

	test("stores the same VTT and sprite bytes for a short file", async () => {
		const mediaFileId = await seedMediaFile("short", 25);
		installFakeFfmpeg([]);

		const result = await trickplayService.generateForMediaFile(mediaFileId);

		expect(result).toEqual({ mediaFileId, frames: 2, sprites: 1 });
		const cues = await cueTrack(mediaFileId);
		const firstUrl = cues.split("\n")[3]?.split("#xywh=")[0];
		if (!firstUrl) throw new Error("Expected a sprite URL in the first cue");
		expect(cues.replaceAll(firstUrl, "<sprite>")).toBe(
			"WEBVTT\n\n00:00:00.000 --> 00:00:12.500\n<sprite>#xywh=0,0,320,180\n\n00:00:12.500 --> 00:00:25.000\n<sprite>#xywh=320,0,320,180\n",
		);
		const sprite = (await storedArtifacts(mediaFileId)).find((artifact) => artifact.contentType === "image/webp");
		if (!sprite) throw new Error("Expected a sprite artifact");
		const stored = await mediaArtifactsService.findFile(mediaFileId, sprite.id);
		if (!stored) throw new Error("Expected the stored sprite");
		expect(new Uint8Array(await stored.file.arrayBuffer())).toEqual(new Uint8Array(SPRITE_BYTES));
	});
});

describe("trickplay storage budget warnings", () => {
	test("reports skipped files once per window instead of once per file", async () => {
		const start = Date.parse("2026-01-01T12:00:00.000Z");
		setSystemTime(new Date(start));
		const warnings: Array<{ skipped?: number }> = [];
		const budget = new StorageBudgetTracker((skipped, details) => {
			warnings.push({ skipped, ...details });
		});
		const service = new TrickplayService(budget);
		const first = await seedMediaFile("budget-first", DURATION_SECONDS);
		const second = await seedMediaFile("budget-second", DURATION_SECONDS);
		const filler = await seedMediaFile("budget-filler", DURATION_SECONDS);
		await service.generateForMediaFile(first);
		await service.generateForMediaFile(second);
		// A third file fills the one GiB budget: neither target's own bytes can make room.
		systemSettingsStore.setRuntimeValue("system.artifacts.coreMaxStorageGb", 1);
		await storeArtifactOfSize(filler, GIB);

		await service.generateForMediaFile(first);
		await service.generateForMediaFile(second);
		expect(warnings).toEqual([]);
		expect(service.isStorageBudgetExhausted()).toBe(true);

		budget.flush();
		expect(warnings).toHaveLength(1);
		expect(warnings).toMatchObject([{ skipped: 2 }]);

		setSystemTime(new Date(start + 5 * 60_000 + 1_000));
		await service.generateForMediaFile(first);
		budget.flush();

		expect(warnings).toHaveLength(2);
		expect(warnings).toMatchObject([{ skipped: 2 }, { skipped: 1 }]);
	});
});

const VAAPI_HWACCEL: DetectedHwaccel = {
	type: "vaapi",
	device: "/dev/dri/renderD128",
	h264Encoder: "h264_vaapi",
	hevcEncoder: "hevc_vaapi",
};

/** A service pinned to a VAAPI host, so the decode-path assertions do not depend on the test machine. */
function vaapiTrickplayService(): TrickplayService {
	return new TrickplayService(undefined, () => VAAPI_HWACCEL);
}

async function seedVideoStream(mediaFileId: string, stream: { codecName: string; width: number; pixelFormat: string }): Promise<void> {
	await db
		.client()
		.insert(schema.mediaFileVideoStreams)
		.values({ mediaFileId, index: 0, height: 1080, isDefault: true, ...stream });
}

/** Commands that seek frames: the hardware-decode gate only applies to these. */
function frameBatchCommands(): string[][] {
	return ffmpegCommands.filter((command) => command.includes("-map"));
}

describe("trickplayService hardware decode", () => {
	test("decodes a 1080p 10-bit HEVC source with the host accelerator", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		await seedVideoStream(mediaFileId, { codecName: "hevc", width: 1920, pixelFormat: "yuv420p10le" });

		await vaapiTrickplayService().generateForMediaFile(mediaFileId);

		const [firstBatch] = frameBatchCommands();
		expect(firstBatch).toContain("-hwaccel");
		expect(firstBatch?.[firstBatch.indexOf("-hwaccel") + 1]).toBe("vaapi");
	});

	test("keeps an H.264 source in software on a hardware host", async () => {
		const mediaFileId = await seedMediaFile("movie", DURATION_SECONDS);
		await seedVideoStream(mediaFileId, { codecName: "h264", width: 1920, pixelFormat: "yuv420p" });

		await vaapiTrickplayService().generateForMediaFile(mediaFileId);

		// 60 frames in batches of five: 12 frame commands, none of them hardware.
		expect(frameBatchCommands()).toHaveLength(12);
		expect(frameBatchCommands().every((command) => !command.includes("-hwaccel"))).toBe(true);
	});

	test("retries a failed hardware batch with software decode", async () => {
		const mediaFileId = await seedMediaFile("movie", 60);
		await seedVideoStream(mediaFileId, { codecName: "hevc", width: 1920, pixelFormat: "yuv420p10le" });
		activeStubs.push(
			stubMethod(ffMpegService, "runToCompletion", async (args: string[]) => {
				ffmpegCommands.push(args);
				if (args.includes("-hwaccel")) return { exitCode: 1, stderr: "hardware decode failed" };
				for (const path of webpOutputs(args)) await Bun.write(path, new Uint8Array(SPRITE_BYTES));

				return { exitCode: 0, stderr: "" };
			}),
		);

		const result = await vaapiTrickplayService().generateForMediaFile(mediaFileId);

		expect(result).toEqual({ mediaFileId, frames: 6, sprites: 1 });
		// Two batches (five frames and one), each attempted with hardware once and retried in software.
		expect(frameBatchCommands().filter((command) => command.includes("-hwaccel"))).toHaveLength(2);
		expect(frameBatchCommands().filter((command) => !command.includes("-hwaccel"))).toHaveLength(2);
	});
});
