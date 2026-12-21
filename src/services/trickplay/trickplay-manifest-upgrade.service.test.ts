import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { eq } from "drizzle-orm";

import { SERVER_VERSION } from "@/config/version.constants";
import { CORE_ARTIFACTS_OWNER } from "@/integrations/drizzle-orm/constants/media-artifacts.constants";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import {
	computeTrickplayPathKey,
	createTrickplayStorageKey,
	parseTrickplayManifest,
	resolveArtifactPath,
	TRICKPLAY_MANIFEST_FILE,
	trickplayManifestFileName,
} from "@/modules/trickplay/trickplay-storage.utils";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { mediaArtifactsService } from "@/services/artifacts/media-artifacts.service";
import { upgradeTrickplayManifests } from "@/services/trickplay/trickplay-manifest-upgrade.service";
import { getStorageHealthPort, registerStorageHealthPort } from "@/utils/storage/storage-health.ports";

import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";

const db = useTestDatabase();
let libraryRoot = "";
let sidecarDirectory = "";

interface SeededVideo {
	readonly filePath: string;
	readonly pathKey: string;
}

/** A sidecar generation as an older server left it: sprites and a cue track with `cues` tiles, rows in the database. */
async function seedGeneration(name: string, cues: number): Promise<SeededVideo> {
	const filePath = join(libraryRoot, `${name}.mkv`);
	const mediaFileId = await insertMovieMediaFile(db.client(), filePath, name);
	await db
		.client()
		.update(schema.mediaFiles)
		.set({ duration: 60, size: 1_000 + cues, sourceMtimeMs: 1_700_000_000_000 + cues })
		.where(eq(schema.mediaFiles.id, mediaFileId));
	const pathKey = computeTrickplayPathKey(filePath);
	const artifacts = [`${name}-sprite`, `${name}-vtt`].map((id) => ({
		id,
		contentType: id.endsWith("-vtt") ? ("text/vtt" as const) : ("image/webp" as const),
		storageKey: createTrickplayStorageKey("sidecar", filePath, pathKey, id),
	}));
	const cueBlocks = Array.from(
		{ length: cues },
		(_, index) => `00:00:0${index}.000 --> 00:00:0${index + 1}.000\n${name}-sprite#xywh=${index * 320},0,320,180`,
	);
	await writeFile(resolveArtifactPath(artifacts[0]?.storageKey ?? ""), "sprite");
	await writeFile(resolveArtifactPath(artifacts[1]?.storageKey ?? ""), `WEBVTT\n\n${cueBlocks.join("\n\n")}\n`);
	await mediaArtifactsService.adoptStored(
		CORE_ARTIFACTS_OWNER,
		artifacts.map((artifact) => ({ mediaFileId, kind: "trickplay" as const, ...artifact })),
	);

	return { filePath, pathKey };
}

/**
 * A generation in the pre-path-keyed layout: its artifacts sit under the artifacts root, where no
 * manifest for the video can ever live, so the upgrade can never give it one.
 */
async function seedLegacyGeneration(name: string): Promise<void> {
	const filePath = join(libraryRoot, `${name}.mkv`);
	const mediaFileId = await insertMovieMediaFile(db.client(), filePath, name);
	// The historical layout: two ids under the artifacts root, not the path-keyed tree.
	const storageKey = `${crypto.randomUUID()}/${crypto.randomUUID()}`;
	await mkdir(dirname(resolveArtifactPath(storageKey)), { recursive: true });
	await writeFile(resolveArtifactPath(storageKey), "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nsprite#xywh=0,0,320,180\n");
	await mediaArtifactsService.adoptStored(CORE_ARTIFACTS_OWNER, [
		{ id: `${name}-vtt`, mediaFileId, kind: "trickplay" as const, contentType: "text/vtt" as const, storageKey },
	]);
}

async function readOwnManifest(video: SeededVideo) {
	return parseTrickplayManifest(await Bun.file(join(sidecarDirectory, trickplayManifestFileName(video.pathKey))).text());
}

async function upgradeMarkerValues(): Promise<string[]> {
	const rows = await db
		.client()
		.select({ value: schema.systemSettings.value })
		.from(schema.systemSettings)
		.where(eq(schema.systemSettings.key, "system.trickplayManifestUpgradeMarker"));

	return rows.map((row) => row.value);
}

beforeEach(async () => {
	await mediaArtifactsService.invalidateByteTotals();
	libraryRoot = await mkdtemp(join(tmpdir(), "rv-trickplay-upgrade-"));
	sidecarDirectory = join(libraryRoot, ".reelvault-trickplay");
	await mkdir(sidecarDirectory, { recursive: true });
});

afterEach(async () => {
	await mediaArtifactsService.invalidateByteTotals();
	await rm(libraryRoot, { recursive: true, force: true });
});

describe("upgradeTrickplayManifests", () => {
	test("gives every version in a shared folder its own manifest and drops the shared file", async () => {
		const theatrical = await seedGeneration("movie-theatrical", 1);
		const bluray = await seedGeneration("movie-bluray", 2);
		// The old server kept one manifest per folder: the theatrical cut's, written first and never replaced.
		await writeFile(
			join(sidecarDirectory, TRICKPLAY_MANIFEST_FILE),
			JSON.stringify({
				version: 1,
				pathKey: theatrical.pathKey,
				filePath: theatrical.filePath,
				size: 5_000,
				mtimeMs: 1_600_000_000_000,
				frames: 1,
				sprites: 1,
				artifacts: [
					{
						id: "movie-theatrical-sprite",
						contentType: "image/webp",
						storageKey: createTrickplayStorageKey("sidecar", theatrical.filePath, theatrical.pathKey, "movie-theatrical-sprite"),
					},
				],
			}),
		);

		expect(await upgradeTrickplayManifests()).toEqual({ current: 0, written: 2, skipped: 0 });

		expect(await readOwnManifest(theatrical)).toMatchObject({
			filePath: theatrical.filePath,
			frames: 1,
			sprites: 1,
			size: 5_000,
			mtimeMs: 1_600_000_000_000,
		});
		expect(await readOwnManifest(bluray)).toMatchObject({
			filePath: bluray.filePath,
			frames: 2,
			sprites: 1,
			size: 1_002,
			mtimeMs: 1_700_000_000_002,
		});
		expect(await Bun.file(join(sidecarDirectory, TRICKPLAY_MANIFEST_FILE)).exists()).toBe(false);
	});

	test("a second run with an unchanged catalog writes nothing and leaves every manifest alone", async () => {
		const theatrical = await seedGeneration("movie-theatrical", 1);
		const bluray = await seedGeneration("movie-bluray", 2);
		await upgradeTrickplayManifests();

		expect(await upgradeTrickplayManifests()).toEqual({ current: 0, written: 0, skipped: 0 });
		expect(await readOwnManifest(theatrical)).toMatchObject({ filePath: theatrical.filePath, frames: 1 });
		expect(await readOwnManifest(bluray)).toMatchObject({ filePath: bluray.filePath, frames: 2 });
	});

	test("records the upgrade marker for a catalog that has none yet", async () => {
		await seedGeneration("movie-theatrical", 1);
		expect(await upgradeMarkerValues()).toEqual([]);

		expect(await upgradeTrickplayManifests()).toEqual({ current: 0, written: 1, skipped: 0 });

		const [marker] = await upgradeMarkerValues();
		expect(marker?.startsWith(`${SERVER_VERSION}:1:2:1:`)).toBe(true);
	});

	test("does not rewrite a missing manifest while the artifact catalog is unchanged", async () => {
		const video = await seedGeneration("movie-theatrical", 1);
		await upgradeTrickplayManifests();
		await rm(join(sidecarDirectory, trickplayManifestFileName(video.pathKey)));

		expect(await upgradeTrickplayManifests()).toEqual({ current: 0, written: 0, skipped: 0 });
		expect(await Bun.file(join(sidecarDirectory, trickplayManifestFileName(video.pathKey))).exists()).toBe(false);
	});

	test("upgrades a generation stored after the upgrade marker was recorded", async () => {
		const theatrical = await seedGeneration("movie-theatrical", 1);
		await upgradeTrickplayManifests();
		const bluray = await seedGeneration("movie-bluray", 2);

		expect(await upgradeTrickplayManifests()).toEqual({ current: 1, written: 1, skipped: 0 });
		expect(await readOwnManifest(theatrical)).toMatchObject({ filePath: theatrical.filePath, frames: 1 });
		expect(await readOwnManifest(bluray)).toMatchObject({ filePath: bluray.filePath, frames: 2 });
	});

	test("does not record the upgrade marker when reading the catalog fails", async () => {
		await seedGeneration("movie-theatrical", 1);
		const failure = new Error("paths read failed");
		const stub = stubMethod(mediaRepository, "findPathsByIds", () => {
			throw failure;
		});
		try {
			await expect(upgradeTrickplayManifests()).rejects.toBe(failure);
		} finally {
			stub.restore();
		}

		expect(await upgradeMarkerValues()).toEqual([]);
		expect(await upgradeTrickplayManifests()).toEqual({ current: 0, written: 1, skipped: 0 });
	});

	test("retries a generation whose cue track was unreadable once it is readable again", async () => {
		const broken = await seedGeneration("movie-broken", 1);
		const cueTrack = resolveArtifactPath(createTrickplayStorageKey("sidecar", broken.filePath, broken.pathKey, "movie-broken-vtt"));
		await writeFile(cueTrack, "not a cue track");

		expect(await upgradeTrickplayManifests()).toEqual({ current: 0, written: 0, skipped: 1 });
		expect(await Bun.file(join(sidecarDirectory, trickplayManifestFileName(broken.pathKey))).exists()).toBe(false);
		expect(await upgradeMarkerValues()).toEqual([]);

		await writeFile(cueTrack, "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nmovie-broken-sprite#xywh=0,0,320,180\n");

		expect(await upgradeTrickplayManifests()).toEqual({ current: 0, written: 1, skipped: 0 });
		expect(await readOwnManifest(broken)).toMatchObject({ filePath: broken.filePath, frames: 1 });
	});
});

describe("upgradeTrickplayManifests with a generation that can never be upgraded", () => {
	test("records the marker when the only generation left is in a layout that can never be upgraded", async () => {
		const video = await seedGeneration("movie-theatrical", 1);
		await seedLegacyGeneration("movie-legacy");

		// The legacy generation is skipped for good; the other still gets its manifest.
		expect(await upgradeTrickplayManifests()).toEqual({ current: 0, written: 1, skipped: 1 });
		expect(await readOwnManifest(video)).toMatchObject({ filePath: video.filePath, frames: 1 });
		expect(await upgradeMarkerValues()).toHaveLength(1);

		// Second boot: the marker short-circuits the scan, so the permanent skip is not redone.
		expect(await upgradeTrickplayManifests()).toEqual({ current: 0, written: 0, skipped: 0 });
	});

	test("keeps the marker back while a path-keyed generation's video is elsewhere, and upgrades it after a move back", async () => {
		const video = await seedGeneration("movie-moved", 1);
		const movedPath = join(libraryRoot, "elsewhere", "movie-moved.mkv");
		await db.client().update(schema.mediaFiles).set({ filePath: movedPath }).where(eq(schema.mediaFiles.filePath, video.filePath));

		// The generation's directory no longer matches the video path, but a move back can restore it.
		expect(await upgradeTrickplayManifests()).toEqual({ current: 0, written: 0, skipped: 1 });
		expect(await upgradeMarkerValues()).toEqual([]);

		await db.client().update(schema.mediaFiles).set({ filePath: video.filePath }).where(eq(schema.mediaFiles.filePath, movedPath));

		expect(await upgradeTrickplayManifests()).toEqual({ current: 0, written: 1, skipped: 0 });
	});
});

describe("upgradeTrickplayManifests with unavailable storage", () => {
	test("skips a generation whose sidecar manifest sits on unavailable storage and retries it later", async () => {
		const video = await seedGeneration("movie-degraded", 1);
		const manifestPath = join(sidecarDirectory, trickplayManifestFileName(video.pathKey));
		const previousPort = getStorageHealthPort();
		registerStorageHealthPort({
			getRootForPath: (path) => (path === manifestPath ? `${manifestPath}-missing-root` : path),
			isRootDegraded: (path) => path === manifestPath,
			recordFailure: () => undefined,
			recordSuccess: () => undefined,
		});

		try {
			expect(await upgradeTrickplayManifests()).toEqual({ current: 0, written: 0, skipped: 1 });
		} finally {
			registerStorageHealthPort(previousPort);
		}

		expect(await Bun.file(manifestPath).exists()).toBe(false);
		expect(await upgradeMarkerValues()).toEqual([]);
		expect(await upgradeTrickplayManifests()).toEqual({ current: 0, written: 1, skipped: 0 });
	});

	test("skips a generation whose cue track sits on unavailable storage and retries it later", async () => {
		const video = await seedGeneration("movie-degraded-cue", 1);
		const cuePath = resolveArtifactPath(createTrickplayStorageKey("sidecar", video.filePath, video.pathKey, "movie-degraded-cue-vtt"));
		const previousPort = getStorageHealthPort();
		registerStorageHealthPort({
			getRootForPath: (path) => (path === cuePath ? `${cuePath}-missing-root` : path),
			isRootDegraded: (path) => path === cuePath,
			recordFailure: () => undefined,
			recordSuccess: () => undefined,
		});

		try {
			expect(await upgradeTrickplayManifests()).toEqual({ current: 0, written: 0, skipped: 1 });
		} finally {
			registerStorageHealthPort(previousPort);
		}

		expect(await Bun.file(join(sidecarDirectory, trickplayManifestFileName(video.pathKey))).exists()).toBe(false);
		expect(await upgradeMarkerValues()).toEqual([]);
		expect(await upgradeTrickplayManifests()).toEqual({ current: 0, written: 1, skipped: 0 });
		expect(await readOwnManifest(video)).toMatchObject({ filePath: video.filePath, frames: 1 });
	});
});
