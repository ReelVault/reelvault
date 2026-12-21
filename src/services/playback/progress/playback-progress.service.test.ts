import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { playbackRepository } from "@/repositories/playback/playback.repository";
import { unitOfWorkRepository } from "@/repositories/shared/unit-of-work.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { discoverService } from "@/services/users/discover/discover.service";
import { resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertPlaybackProgress,
	insertPlaylistItems,
	insertPlaylists,
	insertProfilePolicies,
	insertProfiles,
	insertSeasons,
	insertUsers,
	selectMediaFiles,
	selectPlaybackProgress,
	selectPlaylistItems,
	selectProfileStreamPrefs,
	selectWatchedHistory,
	updateMediaFileDuration,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import type { PlaybackProgressUpdateEvent } from "./playback-progress.publisher";
import { createPlaybackProgressService } from "./playback-progress.service";

// Progress, history, stream prefs, lists and profile preferences go through the real
// repositories against the migrated test database. Stubbed: the realtime publisher (the
// emitted payload is the assertion), the discover cache clear (only observable through this
// call), and one smart-play read that fails, to simulate an outage.
const db = useTestDatabase();
const stubs: Array<{ restore(): void }> = [];
let published: PlaybackProgressUpdateEvent[] = [];

function createService() {
	return createPlaybackProgressService({
		publisher: {
			publishUpdate: (event) => {
				published.push(event);
			},
		},
		runTransaction: (work) => unitOfWorkRepository.run(work),
	});
}

async function seedProfile(): Promise<void> {
	await insertUsers(db.client(), { id: "user-1", name: "Alice", email: "alice@example.test", emailVerified: true });
	await insertProfiles(db.client(), { id: "profile-1", userId: "user-1", name: "Main" });
}

/** A 1000-second movie file; `metadataId` is the title's id and the title's name. */
async function seedMovie(metadataId = "meta-1"): Promise<string> {
	const fileId = await insertMovieMediaFile(db.client(), `/media/${metadataId}/${metadataId}.mkv`, metadataId);
	await updateMediaFileDuration(db.client(), fileId, 1000);

	return fileId;
}

/** A second file of the first file's title, sharing its library, metadata and movie rows. */
async function seedSecondFile(firstFileId: string): Promise<string> {
	const first = (await selectMediaFiles(db.client())).find((row) => row.id === firstFileId);
	if (!first) throw new Error("Expected the first media file");

	const [row] = await insertMediaFiles(db.client(), {
		libraryId: first.libraryId,
		metadataId: first.metadataId,
		movieId: first.movieId,
		filePath: "/media/meta-1/second.mkv",
		fileName: "second.mkv",
		duration: 1000,
	});
	if (!row) throw new Error("Expected the insert to return a media file");

	return row.id;
}

function firstId(rows: Array<{ id: string }>): string {
	const row = rows[0];
	if (!row) throw new Error("Expected the insert to return a row");

	return row.id;
}

/** A two-episode series titled "show-1"; returns the media file id of each episode, in order. */
async function seedSeries(): Promise<[string, string]> {
	const client = db.client();
	const libraryId = firstId(await insertLibraries(client, { name: "Shows", type: "tv_shows" }));
	const metadataId = firstId(
		await insertMetadata(client, { id: "show-1", stableKey: "show-1", title: "show-1", type: "tv_show", releaseDate: "2020-01-01" }),
	);
	const seasonId = firstId(await insertSeasons(client, { stableKey: "show-1-s1", metadataId, seasonNumber: 1 }));

	const fileIds: string[] = [];
	for (const episodeNumber of [1, 2]) {
		const episodeId = firstId(
			await insertEpisodes(client, { stableKey: `show-1-s1e${episodeNumber}`, seasonId, episodeNumber, title: `Episode ${episodeNumber}` }),
		);
		fileIds.push(
			firstId(
				await insertMediaFiles(client, {
					libraryId,
					metadataId,
					episodeId,
					filePath: `/tv/show-1/S01E0${episodeNumber}.mkv`,
					fileName: `S01E0${episodeNumber}.mkv`,
					duration: 1000,
				}),
			),
		);
	}

	return [fileIds[0] ?? "", fileIds[1] ?? ""];
}

/** A series whose episodes are named explicitly; an episode without a file gets none. Returns file ids by episode number. */
async function seedShow(
	metadataId: string,
	episodes: Array<{ number: number; type?: "regular" | "special"; withFile?: boolean }>,
): Promise<Map<number, string>> {
	const client = db.client();
	const libraryId = firstId(await insertLibraries(client, { name: `Shows-${metadataId}`, type: "tv_shows" }));
	const metaId = firstId(
		await insertMetadata(client, { id: metadataId, stableKey: metadataId, title: metadataId, type: "tv_show", releaseDate: "2020-01-01" }),
	);
	const seasonId = firstId(await insertSeasons(client, { stableKey: `${metadataId}-s1`, metadataId: metaId, seasonNumber: 1 }));

	const filesByNumber = new Map<number, string>();
	for (const episode of episodes) {
		const episodeId = firstId(
			await insertEpisodes(client, {
				stableKey: `${metadataId}-s1e${episode.number}-${episode.type ?? "regular"}`,
				seasonId,
				episodeNumber: episode.number,
				title: `Episode ${episode.number}`,
				episodeType: episode.type ?? "regular",
			}),
		);
		if (episode.withFile === false) continue;

		const filePath = `/tv/${metadataId}/S01E${String(episode.number).padStart(2, "0")}.mkv`;
		const [file] = await insertMediaFiles(client, {
			libraryId,
			metadataId: metaId,
			episodeId,
			filePath,
			fileName: filePath.slice(filePath.lastIndexOf("/") + 1),
			duration: 1000,
		});
		if (!file) throw new Error("Expected the insert to return a media file");

		filesByNumber.set(episode.number, file.id);
	}

	return filesByNumber;
}

async function seedProgress(
	fileId: string,
	values: {
		position: number;
		completed?: boolean;
		audioStreamIndex?: number;
		subtitleId?: string;
		dismissedAt?: Date;
		updatedAt?: Date;
		profileId?: string;
	},
): Promise<void> {
	await insertPlaybackProgress(db.client(), {
		profileId: values.profileId ?? "profile-1",
		mediaFileId: fileId,
		position: values.position,
		duration: 1000,
		completed: values.completed ?? false,
		audioStreamIndex: values.audioStreamIndex ?? null,
		subtitleId: values.subtitleId ?? null,
		dismissedAt: values.dismissedAt ?? null,
		updatedAt: values.updatedAt,
	});
}

async function seedWatchlist(metadataId: string): Promise<void> {
	const when = new Date("2026-01-01T00:00:00Z");
	const [existingPlaylist] = await db
		.client()
		.select({ id: schema.playlists.id })
		.from(schema.playlists)
		.where(eq(schema.playlists.id, "list-1"));
	if (!existingPlaylist) {
		await insertPlaylists(db.client(), {
			id: "list-1",
			profileId: "profile-1",
			kind: "watchlist",
			name: null,
			description: null,
			autoRemoveWatched: false,
			createdAt: when,
			updatedAt: when,
		});
	}
	const existing = await selectPlaylistItems(db.client());
	await insertPlaylistItems(db.client(), {
		id: `list-1-item-${existing.length}`,
		playlistId: "list-1",
		metadataId,
		position: existing.length,
		addedAt: when,
	});
}

/** Counts the title-wide smart-play reads a completion performs, delegating to the real repository. */
function countWideProgressReads(): { calls(): number } {
	let calls = 0;
	const realWideRead = playbackRepository.findPlaybackProgressAndSmartPlayData;
	stubs.push(
		stubMethod(playbackRepository, "findPlaybackProgressAndSmartPlayData", (metadataId: string, profileId: string) => {
			calls++;

			return realWideRead(metadataId, profileId);
		}),
	);

	return { calls: () => calls };
}

/** The per-list toggle lives on the default list row itself. */
async function setAutoRemoveWatched(enabled: boolean): Promise<void> {
	await db.client().update(schema.playlists).set({ autoRemoveWatched: enabled }).where(eq(schema.playlists.id, "list-1"));
}
async function storedProgress() {
	return await selectPlaybackProgress(db.client());
}

async function storedWatchlist() {
	return await selectPlaylistItems(db.client());
}

async function storedEvents() {
	return await db.client().select().from(schema.playbackEvents);
}

beforeEach(async () => {
	published = [];
	await seedProfile();
	// The per-profile overrides cache outlives each test's database, so reset it with the rows.
	await profilePreferencesRepository.reset({ profileId: "profile-1" });
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

describe("playback progress service: recording progress", () => {
	test("normalizes position, stores progress, records the play and publishes the update", async () => {
		const fileId = await seedMovie();

		await expect(createService().updatePlaybackProgress(fileId, { position: 1500 }, "profile-1")).resolves.toEqual({ success: true });

		expect(await storedProgress()).toEqual([
			expect.objectContaining({ mediaFileId: fileId, position: 1000, duration: 1000, completed: true }),
		]);
		expect(await selectWatchedHistory(db.client())).toHaveLength(1);
		expect(published[0]).toMatchObject({ mediaFileId: fileId, position: 1000, completed: true });
	});

	test("finishing a title clears the profile's discover/insight caches; plain progress does not", async () => {
		const cleared = stubMethod(discoverService, "markStale", () => undefined);
		stubs.push(cleared);
		const fileId = await seedMovie();
		const service = createService();

		await service.updatePlaybackProgress(fileId, { position: 100 }, "profile-1");
		expect(cleared.calls).toHaveLength(0);

		await service.updatePlaybackProgress(fileId, { position: 1000 }, "profile-1");
		expect(cleared.calls).toEqual([["profile-1"]]);
	});

	test("keeps the previous stream selection when the request omits it", async () => {
		const fileId = await seedMovie();
		await seedProgress(fileId, { position: 0, audioStreamIndex: 2, subtitleId: "sub-1" });

		await createService().updatePlaybackProgress(fileId, { position: 100 }, "profile-1");

		expect(await storedProgress()).toEqual([
			expect.objectContaining({ position: 100, completed: false, audioStreamIndex: 2, subtitleId: "sub-1" }),
		]);
		expect(await selectWatchedHistory(db.client())).toHaveLength(0);
	});

	test("does not record the play again for a file that is already completed", async () => {
		const fileId = await seedMovie();
		await seedProgress(fileId, { position: 1000, completed: true });

		await createService().updatePlaybackProgress(fileId, { position: 1000 }, "profile-1");

		expect(await selectWatchedHistory(db.client())).toHaveLength(0);
	});

	test("marks a file with no known duration watched at position zero", async () => {
		const fileId = await insertMovieMediaFile(db.client(), "/media/no-duration.mkv", "meta-no-duration");

		await createService().updatePlaybackProgress(fileId, { position: Number.MAX_SAFE_INTEGER }, "profile-1");

		expect(await storedProgress()).toEqual([expect.objectContaining({ mediaFileId: fileId, position: 0, duration: 0, completed: true })]);
		expect(published[0]).toMatchObject({ position: 0, duration: 0, completed: true });
	});
});

describe("playback progress service: resets and bulk changes", () => {
	test("reset clears the progress of every file of the title", async () => {
		const fileA = await seedMovie();
		const fileB = await seedSecondFile(fileA);
		await seedProgress(fileA, { position: 100 });
		await seedProgress(fileB, { position: 200 });

		await createService().resetPlaybackProgress(fileA, "profile-1");

		expect(await storedProgress()).toEqual([]);
	});

	test("reset with scope file clears only that file", async () => {
		const fileA = await seedMovie();
		const fileB = await seedSecondFile(fileA);
		await seedProgress(fileA, { position: 100 });
		await seedProgress(fileB, { position: 200 });

		await createService().resetPlaybackProgress(fileA, "profile-1", "file");

		expect((await storedProgress()).map((row) => row.mediaFileId)).toEqual([fileB]);
	});

	test("bulk unwatch removes the progress of each distinct file", async () => {
		const fileA = await seedMovie();
		const fileB = await seedSecondFile(fileA);
		await seedProgress(fileA, { position: 100 });
		await seedProgress(fileB, { position: 200 });

		const result = await createService().setWatchStateBulk({ ids: [fileA, fileB, fileA], watched: false }, "profile-1");

		expect(result).toEqual({ updated: 2 });
		expect(await storedProgress()).toEqual([]);
	});

	test("bulk watch marks each file watched at its full duration", async () => {
		const fileA = await seedMovie();
		const fileB = await seedSecondFile(fileA);

		await createService().setWatchStateBulk({ ids: [fileA, fileB], watched: true }, "profile-1");

		const rows = await storedProgress();
		expect(rows).toHaveLength(2);
		expect(rows).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ mediaFileId: fileA, position: 1000, completed: true }),
				expect.objectContaining({ mediaFileId: fileB, position: 1000, completed: true }),
			]),
		);
	});

	test("bulk watch keeps the saved track choices and records one play per newly finished file", async () => {
		const cleared = stubMethod(discoverService, "markStale", () => undefined);
		stubs.push(cleared);
		const fileA = await seedMovie();
		const fileB = await seedSecondFile(fileA);
		await seedProgress(fileA, { position: 100, audioStreamIndex: 2, subtitleId: "sub-pl" });

		await createService().setWatchStateBulk({ ids: [fileA, fileB], watched: true }, "profile-1");

		expect(cleared.calls).toEqual([["profile-1"]]);

		const progress = await storedProgress();
		expect(progress.find((row) => row.mediaFileId === fileA)).toMatchObject({
			position: 1000,
			completed: true,
			audioStreamIndex: 2,
			subtitleId: "sub-pl",
		});
		const history = await selectWatchedHistory(db.client());
		expect(history.map((row) => row.mediaFileId).toSorted()).toEqual([fileA, fileB].toSorted());
		expect(history.every((row) => row.isFullWatch && row.durationWatched === 1000)).toBe(true);
		expect(published.map((event) => event.mediaFileId).toSorted()).toEqual([fileA, fileB].toSorted());

		// A second bulk of already-watched files must not add another play per file.
		await createService().setWatchStateBulk({ ids: [fileA, fileB], watched: true }, "profile-1");

		expect(await selectWatchedHistory(db.client())).toHaveLength(2);
	});

	test("bulk rejects the whole request when one file is unknown and writes nothing", async () => {
		const fileA = await seedMovie();
		await seedProgress(fileA, { position: 100 });

		await expect(createService().setWatchStateBulk({ ids: [fileA, "missing-file"], watched: false }, "profile-1")).rejects.toHaveProperty(
			"code",
			"entity.not_found",
		);

		expect(await storedProgress()).toEqual([expect.objectContaining({ mediaFileId: fileA, position: 100 })]);
	});
});

describe("playback progress service: auto-remove lists", () => {
	test("finishing a title takes it off the default list when the list removes watched titles", async () => {
		const fileId = await seedMovie();
		await seedWatchlist("meta-1");
		await setAutoRemoveWatched(true);

		await createService().updatePlaybackProgress(fileId, { position: 1000 }, "profile-1");

		expect(await storedWatchlist()).toEqual([]);
	});

	test("keeps the title on the list when its auto-remove toggle is off", async () => {
		const fileId = await seedMovie();
		await seedWatchlist("meta-1");

		await createService().updatePlaybackProgress(fileId, { position: 1000 }, "profile-1");

		expect(await storedWatchlist()).toHaveLength(1);
	});

	test("keeps a series while one of its episodes is still unwatched, even with removal on", async () => {
		const [episodeOne] = await seedSeries();
		await seedWatchlist("show-1");
		await setAutoRemoveWatched(true);

		await createService().updatePlaybackProgress(episodeOne, { position: 1000 }, "profile-1");

		expect(await storedWatchlist()).toHaveLength(1);
	});

	test("removes a series from the default list once every episode is watched", async () => {
		const [episodeOne, episodeTwo] = await seedSeries();
		await seedWatchlist("show-1");
		await setAutoRemoveWatched(true);
		const service = createService();

		await service.updatePlaybackProgress(episodeOne, { position: 1000 }, "profile-1");
		await service.updatePlaybackProgress(episodeTwo, { position: 1000 }, "profile-1");

		expect(await storedWatchlist()).toEqual([]);
	});

	test("bulk watch removes every finished title from auto-remove lists", async () => {
		const fileA = await seedMovie();
		const fileB = await seedMovie("meta-2");
		await seedWatchlist("meta-1");
		await seedWatchlist("meta-2");
		await setAutoRemoveWatched(true);

		const result = await createService().setWatchStateBulk({ ids: [fileA, fileB], watched: true }, "profile-1");

		expect(result).toEqual({ updated: 2 });
		expect(await storedWatchlist()).toEqual([]);
		const progress = await storedProgress();
		expect(progress.find((row) => row.mediaFileId === fileA)).toMatchObject({ completed: true });
		expect(progress.find((row) => row.mediaFileId === fileB)).toMatchObject({ completed: true });
	});

	test("bulk watch keeps a series on the list while one episode is still unwatched", async () => {
		const [episodeOne] = await seedSeries();
		await seedWatchlist("show-1");
		await setAutoRemoveWatched(true);

		await createService().setWatchStateBulk({ ids: [episodeOne], watched: true }, "profile-1");

		expect(await storedWatchlist()).toHaveLength(1);
		expect(await storedProgress()).toEqual([expect.objectContaining({ mediaFileId: episodeOne, completed: true })]);
	});

	test("bulk watch removes a series when its last unwatched episode finishes", async () => {
		const [episodeOne, episodeTwo] = await seedSeries();
		await seedProgress(episodeOne, { position: 1000, completed: true });
		await seedWatchlist("show-1");
		await setAutoRemoveWatched(true);

		await createService().setWatchStateBulk({ ids: [episodeTwo], watched: true }, "profile-1");

		expect(await storedWatchlist()).toEqual([]);
	});

	test("bulk watch keeps the title on the list when its auto-remove toggle is off", async () => {
		const fileId = await seedMovie();
		await seedWatchlist("meta-1");

		await createService().setWatchStateBulk({ ids: [fileId], watched: true }, "profile-1");

		expect(await storedWatchlist()).toHaveLength(1);
	});

	test("bulk watch of an already completed file does not remove its title from the watchlist", async () => {
		const fileId = await seedMovie();
		await seedProgress(fileId, { position: 1000, completed: true });
		await seedWatchlist("meta-1");
		await setAutoRemoveWatched(true);

		await createService().setWatchStateBulk({ ids: [fileId], watched: true }, "profile-1");

		expect(await storedWatchlist()).toHaveLength(1);
	});
});

describe("playback progress service: auto-remove gate", () => {
	test("completion skips the title-wide progress read when no list auto-removes watched titles", async () => {
		const fileId = await seedMovie();
		await seedWatchlist("meta-1");
		const wideReads = countWideProgressReads();

		await expect(createService().updatePlaybackProgress(fileId, { position: 1000 }, "profile-1")).resolves.toEqual({ success: true });

		expect(wideReads.calls()).toBe(0);
		expect(await storedWatchlist()).toEqual([expect.objectContaining({ playlistId: "list-1", metadataId: "meta-1" })]);
		expect(await storedProgress()).toEqual([
			expect.objectContaining({ mediaFileId: fileId, position: 1000, duration: 1000, completed: true }),
		]);
	});

	test("completion reads the title-wide progress once and removes the watched title when a list auto-removes it", async () => {
		const fileId = await seedMovie();
		await seedWatchlist("meta-1");
		await setAutoRemoveWatched(true);
		const wideReads = countWideProgressReads();

		await createService().updatePlaybackProgress(fileId, { position: 1000 }, "profile-1");

		expect(wideReads.calls()).toBe(1);
		expect(await storedWatchlist()).toEqual([]);
		expect(await storedProgress()).toEqual([
			expect.objectContaining({ mediaFileId: fileId, position: 1000, duration: 1000, completed: true }),
		]);
	});
});

describe("playback progress service: reads and language preferences", () => {
	test("getContinueWatching lists the title's stored progress", async () => {
		const fileId = await seedMovie();
		await seedProgress(fileId, { position: 600 });

		const { data: items } = await createService().getContinueWatching("profile-1", 12);

		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ mediaFileId: fileId, metadata: { type: "movie" } });
	});

	test("getContinueWatching defaults to twelve items", async () => {
		const progressRows = Array.from({ length: 13 }, (_, index) => ({
			mediaFileId: `file-${index}`,
			metadataId: `meta-${index}`,
			movieId: `movie-${index}`,
			episodeId: null,
			position: 600,
			duration: 1000,
			completed: false,
			audioStreamIndex: null,
			subtitleId: null,
			updatedAt: new Date(Date.UTC(2026, 0, index + 1)),
			dismissedAt: null,
		}));
		stubs.push(
			stubMethod(playbackRepository, "findContinueWatchingData", () =>
				Promise.resolve({
					progressRows,
					metadataList: progressRows.map((row) => ({
						id: row.metadataId,
						title: row.metadataId,
						type: "movie" as const,
						numberingMode: null,
						addedAt: row.updatedAt,
					})),
					mediaFiles: [],
					seasons: [],
					episodes: [],
					backdrops: [],
				}),
			),
		);

		const { data } = await createService().getContinueWatching("profile-1");

		expect(data).toHaveLength(12);
	});

	test("dismissing a title hides it without resetting progress", async () => {
		const fileId = await seedMovie();
		await seedProgress(fileId, { position: 600 });

		await createService().dismissContinueWatching("meta-1", "profile-1");

		expect(await storedProgress()).toEqual([
			expect.objectContaining({ mediaFileId: fileId, position: 600, dismissedAt: expect.any(Date) }),
		]);
	});

	test("dismissing a title refuses one above the profile's rating ceiling", async () => {
		const fileId = await seedMovie();
		await seedProgress(fileId, { position: 600 });
		await insertProfilePolicies(db.client(), {
			id: "policy-pg",
			name: "Up to PG",
			rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": false },
		});
		await db.client().update(schema.profiles).set({ policyId: "policy-pg" }).where(eq(schema.profiles.id, "profile-1"));
		await db.client().update(schema.metadata).set({ contentRating: "R" }).where(eq(schema.metadata.id, "meta-1"));

		await expect(createService().dismissContinueWatching("meta-1", "profile-1")).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "meta-1" },
		});
		expect(await storedProgress()).toEqual([expect.objectContaining({ mediaFileId: fileId, dismissedAt: null })]);
	});

	test("requires an authenticated profile", async () => {
		const failure: unknown = await createService()
			.updatePlaybackProgress("file-1", { position: 10 })
			.catch((error: unknown) => error);

		expect(failure).toMatchObject({ category: "unauthorized", code: "auth.profile_required" });
	});

	test("persists picked track languages per title and keeps the audio language when only subtitles change", async () => {
		const fileId = await seedMovie();
		const service = createService();

		await service.updatePlaybackProgress(fileId, { position: 100, audioLanguage: "jpn", subtitleLanguage: "pol" }, "profile-1");
		expect(await selectProfileStreamPrefs(db.client())).toEqual([
			expect.objectContaining({ profileId: "profile-1", metadataId: "meta-1", audioLanguage: "jpn", subtitleLanguage: "pol" }),
		]);

		await service.updatePlaybackProgress(fileId, { position: 200, subtitleLanguage: null }, "profile-1");
		expect(await selectProfileStreamPrefs(db.client())).toEqual([
			expect.objectContaining({ audioLanguage: "jpn", subtitleLanguage: null }),
		]);
	});

	test("does not touch stream prefs when no language is sent", async () => {
		const fileId = await seedMovie();

		await createService().updatePlaybackProgress(fileId, { position: 100 }, "profile-1");

		expect(await selectProfileStreamPrefs(db.client())).toHaveLength(0);
	});
});

describe("playback progress service: progress fragment reads", () => {
	test("getPlaybackProgress skips the fileProgress fragment when the include set omits it and keeps it otherwise", async () => {
		const fileId = await seedMovie();
		await seedProgress(fileId, { position: 600, updatedAt: new Date("2026-01-02T00:00:00.000Z") });
		const service = createService();
		const progressItem = expect.objectContaining({
			mediaFileId: fileId,
			position: 600,
			duration: 1000,
			completed: false,
			updatedAt: "2026-01-02T00:00:00.000Z",
		});

		const core = await service.getPlaybackProgress("meta-1", "profile-1", undefined, new Set());
		const full = await service.getPlaybackProgress("meta-1", "profile-1");
		const included = await service.getPlaybackProgress("meta-1", "profile-1", undefined, new Set(["fileProgress"]));

		expect(core).toEqual({
			status: "in_progress",
			progress: progressItem,
			resumePositionSeconds: 600,
			completedEpisodes: 0,
			totalEpisodes: 0,
			episodes: {},
		});
		const fullKeys = ["completedEpisodes", "episodes", "fileProgress", "progress", "resumePositionSeconds", "status", "totalEpisodes"];
		const expectedFull = expect.objectContaining({
			status: "in_progress",
			progress: progressItem,
			resumePositionSeconds: 600,
			fileProgress: { [fileId]: { status: "in_progress", progress: progressItem, resumePositionSeconds: 600 } },
			completedEpisodes: 0,
			totalEpisodes: 0,
			episodes: {},
		});
		expect(Object.keys(full).toSorted()).toEqual(fullKeys);
		expect(full).toEqual(expectedFull);
		expect(Object.keys(included).toSorted()).toEqual(fullKeys);
		expect(included).toEqual(expectedFull);
	});

	test("getPlaybackProgress answers no fileProgress for a fields projection without the include", async () => {
		const fileId = await seedMovie();
		await seedProgress(fileId, { position: 600, updatedAt: new Date("2026-01-02T00:00:00.000Z") });
		const service = createService();

		const fieldsOnly = await service.getPlaybackProgress("meta-1", "profile-1", { fields: "fileProgress" }, new Set());
		const fieldsIncluded = await service.getPlaybackProgress("meta-1", "profile-1", { fields: "fileProgress" }, new Set(["fileProgress"]));

		expect(Object.keys(fieldsOnly).toSorted()).toEqual([]);
		expect(Object.keys(fieldsIncluded).toSorted()).toEqual(["fileProgress"]);
		expect(fieldsIncluded).toEqual(
			expect.objectContaining({
				fileProgress: {
					[fileId]: {
						status: "in_progress",
						progress: expect.objectContaining({ mediaFileId: fileId, position: 600, duration: 1000, completed: false }),
						resumePositionSeconds: 600,
					},
				},
			}),
		);
	});
});

describe("playback progress service: continue watching wiring", () => {
	test("checks title existence and stores a pin in the same transaction", async () => {
		await seedMovie("meta-1");
		const service = createService();
		let checkTx: DatabaseTransaction | undefined;
		let writeTx: DatabaseTransaction | undefined;
		const realExisting = metadataRepository.findExistingIds.bind(metadataRepository);
		const realPin = profilePreferencesRepository.setContinueWatchingPin.bind(profilePreferencesRepository);
		stubs.push(
			stubMethod(metadataRepository, "findExistingIds", (ids: readonly string[], tx?: DatabaseTransaction) => {
				checkTx = tx;
				return realExisting(ids, tx);
			}),
			stubMethod(profilePreferencesRepository, "setContinueWatchingPin", (input: Parameters<typeof realPin>[0]) => {
				writeTx = input.tx;
				return realPin(input);
			}),
		);

		await service.setContinueWatchingPin("meta-1", true, "profile-1");

		expect(checkTx).toBe(writeTx);
		expect(checkTx).not.toBeUndefined();
		expect(await profilePreferencesRepository.getContinueWatchingPins({ profileId: "profile-1" })).toEqual(["meta-1"]);
	});

	test("forwards the stored pin ordering and the include-dismissed flag to the builder", async () => {
		const fileId = await seedMovie();
		const dismissedAt = new Date("2026-01-03T04:05:06Z");
		await seedProgress(fileId, { position: 600, dismissedAt, updatedAt: new Date("2026-01-02T00:00:00Z") });
		const service = createService();
		await service.setContinueWatchingPin("meta-1", true, "profile-1");

		expect((await service.getContinueWatching("profile-1", 12)).data).toEqual([]);
		const { data } = await service.getContinueWatching("profile-1", 12, { includeDismissed: true });

		expect(data).toHaveLength(1);
		expect(data[0]).toMatchObject({ metadata: { id: "meta-1" } });
	});
});

describe("playback progress service: combined continue watching state", () => {
	test("a combined patch rolls the dismissal back when the pin write fails", async () => {
		const fileId = await seedMovie();
		await seedProgress(fileId, { position: 600 });
		stubs.push(stubMethod(profilePreferencesRepository, "setContinueWatchingPin", () => Promise.reject(new Error("pin write failed"))));

		await expect(
			createService().updateContinueWatchingState("meta-1", { dismissed: true, pinned: true }, "profile-1"),
		).rejects.toMatchObject({ category: "internal" });

		expect(await storedProgress()).toEqual([expect.objectContaining({ mediaFileId: fileId, position: 600, dismissedAt: null })]);
	});
});

describe("playback progress service: paused titles", () => {
	/** Titles the paused list (`includeDismissed=true`) returns, as metadata ids. */
	async function pausedTitleIds(): Promise<string[]> {
		const { data } = await createService().getContinueWatching("profile-1", 12, { includeDismissed: true });

		return data.map((item) => item.metadata.id);
	}

	test("a series finished out of order and then dismissed is not paused", async () => {
		const [episodeOne, episodeTwo] = await seedSeries();
		// Episode two was finished first, then episode one: the most recent row is the completed episode one.
		await seedProgress(episodeTwo, { position: 1000, completed: true, updatedAt: new Date("2026-01-01T00:00:00Z") });
		await seedProgress(episodeOne, { position: 1000, completed: true, updatedAt: new Date("2026-01-02T00:00:00Z") });
		await createService().dismissContinueWatching("show-1", "profile-1");

		expect(await pausedTitleIds()).toEqual([]);
	});

	test("a dismissed series marked watched in bulk is not paused", async () => {
		const [episodeOne, episodeTwo] = await seedSeries();
		await seedProgress(episodeOne, { position: 300, updatedAt: new Date("2026-01-01T00:00:00Z") });
		await createService().dismissContinueWatching("show-1", "profile-1");

		await createService().setWatchStateBulk({ ids: [episodeOne, episodeTwo], watched: true }, "profile-1");

		expect(await pausedTitleIds()).toEqual([]);
	});

	test("a dismissed movie marked watched in bulk is not paused", async () => {
		const fileId = await seedMovie();
		await seedProgress(fileId, { position: 600, updatedAt: new Date("2026-01-01T00:00:00Z") });
		await createService().dismissContinueWatching("meta-1", "profile-1");

		await createService().setWatchStateBulk({ ids: [fileId], watched: true }, "profile-1");

		expect(await pausedTitleIds()).toEqual([]);
	});

	test("resetting a paused series removes it from the paused list", async () => {
		const [episodeOne] = await seedSeries();
		await seedProgress(episodeOne, { position: 300, updatedAt: new Date("2026-01-01T00:00:00Z") });
		await createService().dismissContinueWatching("show-1", "profile-1");
		expect(await pausedTitleIds()).toEqual(["show-1"]);

		await createService().resetPlaybackProgress(episodeOne, "profile-1");

		expect(await pausedTitleIds()).toEqual([]);
	});

	test("marking a paused series unwatched removes it from the paused list", async () => {
		const [episodeOne, episodeTwo] = await seedSeries();
		await seedProgress(episodeOne, { position: 300, updatedAt: new Date("2026-01-01T00:00:00Z") });
		await createService().dismissContinueWatching("show-1", "profile-1");
		expect(await pausedTitleIds()).toEqual(["show-1"]);

		await createService().setWatchStateBulk({ ids: [episodeOne, episodeTwo], watched: false }, "profile-1");

		expect(await pausedTitleIds()).toEqual([]);
	});
});

describe("playback progress service: smart play batch", () => {
	/** One client acquisition per statement in this read-only path: the batch plus the preference read. */
	async function withCountedClientCalls<T>(work: () => Promise<T>): Promise<{ result: T; calls: number }> {
		const original = databaseFactory.getClient.bind(databaseFactory);
		let calls = 0;
		const stub = stubMethod(databaseFactory, "getClient", (options: Parameters<typeof databaseFactory.getClient>[0]) => {
			calls++;

			return original(options);
		});
		try {
			return { result: await work(), calls };
		} finally {
			stub.restore();
		}
	}

	test("batches smart play and maps per-id repository data", async () => {
		const fileId = await seedMovie();

		const result = await createService().getSmartPlayBatch(["meta-1", "meta-2", "  "], "profile-1");

		expect(result.suggestions).toHaveLength(2);
		expect(result.suggestions[0]).toEqual({
			metadataId: "meta-1",
			suggestion: { type: "new", mediaFileId: fileId, resumePositionSeconds: null, seriesTitle: "meta-1", year: 2020 },
		});
		expect(result.suggestions[1]).toEqual({ metadataId: "meta-2", suggestion: null });
	});

	test("reads one preference set alongside the batch statement", async () => {
		const fileId = await seedMovie();
		// A preference write invalidates the cache so the measured read is cold.
		await profilePreferencesRepository.setSeriesSpecialsPolicy({
			profileId: "profile-1",
			metadataId: "meta-1",
			policy: "seasonZero",
		});

		// The auth derive fills the profile cache on every real request; warm it here so the
		// ceiling check's policy resolution is the cache hit production pays, not a cold lookup.
		await resolveProfilePolicy("profile-1");
		const { result, calls } = await withCountedClientCalls(async () => await createService().getSmartPlayBatch(["meta-1"], "profile-1"));

		expect(calls).toBe(2);
		expect(result.suggestions).toEqual([
			{
				metadataId: "meta-1",
				suggestion: { type: "new", mediaFileId: fileId, resumePositionSeconds: null, seriesTitle: "meta-1", year: 2020 },
			},
		]);
	});

	test("batch smart play answers every one of sixty ids", async () => {
		await seedMovie();
		const ids = Array.from({ length: 60 }, (_, index) => `meta-${index}`);

		const result = await createService().getSmartPlayBatch(ids, "profile-1");

		expect(result.suggestions).toHaveLength(60);
	});

	test("batch smart play refuses more than five hundred ids instead of cutting the list", async () => {
		const ids = Array.from({ length: 501 }, (_, index) => `meta-${index}`);

		await expect(createService().getSmartPlayBatch(ids, "profile-1")).rejects.toMatchObject({
			category: "validation",
			code: "validation.id_batch_too_large",
		});
	});

	test("watch statuses refuse more than five hundred ids instead of cutting the list", async () => {
		const ids = Array.from({ length: 501 }, (_, index) => `meta-${index}`);

		await expect(createService().getWatchStatuses(ids, "profile-1")).rejects.toMatchObject({
			category: "validation",
			code: "validation.id_batch_too_large",
		});
	});

	test("degrades the whole batch to null suggestions when the repository fails", async () => {
		await seedMovie();
		await seedWatchlist("meta-1");
		stubs.push(stubMethod(playbackRepository, "findSmartPlayBatchData", () => Promise.reject(new Error("batch repository failure"))));

		const result = await createService().getSmartPlayBatch(["meta-1", "meta-2"], "profile-1");

		expect(result.suggestions).toHaveLength(2);
		expect(result.suggestions[0]).toMatchObject({ metadataId: "meta-1", suggestion: null });
		expect(result.suggestions[1]).toMatchObject({ metadataId: "meta-2", suggestion: null });
	});
});

describe("playback progress service: smart play resume", () => {
	test("single and batch smart play agree on the resume position of an in-progress movie", async () => {
		const fileId = await seedMovie();
		await seedProgress(fileId, { position: 600 });
		const service = createService();

		const single = await service.getSmartPlay("meta-1", "profile-1");
		const batch = await service.getSmartPlayBatch(["meta-1"], "profile-1");

		expect(single.suggestion).toEqual({
			type: "continue",
			mediaFileId: fileId,
			audioStreamIndex: null,
			subtitleId: null,
			resumePositionSeconds: 600,
			seriesTitle: "meta-1",
			year: 2020,
		});
		expect(batch.suggestions[0]?.suggestion).toEqual(single.suggestion);
	});

	test("single and batch smart play start a completed or near-end movie from the beginning", async () => {
		const finishedFile = await seedMovie("meta-finished");
		await seedProgress(finishedFile, { position: 1000, completed: true });
		const nearEndFile = await seedMovie("meta-near-end");
		await seedProgress(nearEndFile, { position: 950 });
		const service = createService();

		const finishedSingle = await service.getSmartPlay("meta-finished", "profile-1");
		const finishedBatch = await service.getSmartPlayBatch(["meta-finished"], "profile-1");
		const nearEndSingle = await service.getSmartPlay("meta-near-end", "profile-1");
		const nearEndBatch = await service.getSmartPlayBatch(["meta-near-end"], "profile-1");

		expect(finishedSingle.suggestion).toEqual({
			type: "new",
			mediaFileId: finishedFile,
			resumePositionSeconds: null,
			seriesTitle: "meta-finished",
			year: 2020,
		});
		expect(finishedBatch.suggestions[0]?.suggestion).toEqual(finishedSingle.suggestion);
		expect(nearEndSingle.suggestion).toEqual({
			type: "new",
			mediaFileId: nearEndFile,
			resumePositionSeconds: null,
			seriesTitle: "meta-near-end",
			year: 2020,
		});
		expect(nearEndBatch.suggestions[0]?.suggestion).toEqual(nearEndSingle.suggestion);
	});

	test("single and batch smart play derive the next episode's resume position consistently", async () => {
		const [episodeOneFile, episodeTwoFile] = await seedSeries();
		await seedProgress(episodeOneFile, { position: 1000, completed: true, updatedAt: new Date("2026-01-02T00:00:00Z") });
		await seedProgress(episodeTwoFile, {
			position: 400,
			updatedAt: new Date("2026-01-01T00:00:00Z"),
		});
		const service = createService();

		const single = await service.getSmartPlay("show-1", "profile-1");
		const batch = await service.getSmartPlayBatch(["show-1"], "profile-1");

		expect(single.suggestion).toEqual({
			type: "next_episode",
			mediaFileId: episodeTwoFile,
			resumePositionSeconds: 400,
			seasonNumber: 1,
			episodeNumber: 2,
			episodeTitle: "Episode 2",
			seriesTitle: "show-1",
			year: 2020,
		});
		expect(batch.suggestions[0]?.suggestion).toEqual(single.suggestion);
	});
});

describe("playback progress service: watch status batch", () => {
	test("reports a half-watched series as in progress until its last episode is watched", async () => {
		const [firstEpisode, secondEpisode] = await seedSeries();
		await seedProgress(firstEpisode, { position: 1000, completed: true });
		const service = createService();

		expect(await service.getWatchStatuses(["show-1"], "profile-1")).toEqual({
			statuses: [{ metadataId: "show-1", status: "in_progress", progressPercent: 50 }],
		});

		await seedProgress(secondEpisode, { position: 1000, completed: true });

		expect(await service.getWatchStatuses(["show-1"], "profile-1")).toEqual({
			statuses: [{ metadataId: "show-1", status: "watched", progressPercent: null }],
		});
	});

	test("reports a started movie with the share of it played", async () => {
		const fileId = await seedMovie();
		await seedProgress(fileId, { position: 250 });

		const result = await createService().getWatchStatuses(["meta-1"], "profile-1");

		expect(result.statuses).toEqual([{ metadataId: "meta-1", status: "in_progress", progressPercent: 25 }]);
	});

	test("reports untouched and unknown titles as unwatched, in request order, once each", async () => {
		await seedMovie("meta-2");

		const result = await createService().getWatchStatuses(["missing", "meta-2", "missing"], "profile-1");

		expect(result.statuses).toEqual([
			{ metadataId: "missing", status: "unwatched", progressPercent: null },
			{ metadataId: "meta-2", status: "unwatched", progressPercent: null },
		]);
	});
});

describe("playback progress service: watch status batch edge cases", () => {
	test("reports a restarted movie from its newest progress row, not its older completion", async () => {
		const firstFile = await seedMovie();
		const secondFile = await seedSecondFile(firstFile);
		await seedProgress(firstFile, { position: 1000, completed: true, updatedAt: new Date("2026-01-01T00:00:00Z") });
		await seedProgress(secondFile, { position: 500, updatedAt: new Date("2026-01-02T00:00:00Z") });

		const result = await createService().getWatchStatuses(["meta-1"], "profile-1");

		expect(result.statuses).toEqual([{ metadataId: "meta-1", status: "in_progress", progressPercent: 50 }]);
	});

	test("reports an episode from its newest file row when files disagree", async () => {
		const [firstEpisode, secondEpisode] = await seedSeries();
		const firstFile = (await selectMediaFiles(db.client())).find((row) => row.id === firstEpisode);
		if (!firstFile) throw new Error("Expected the first episode file");
		const [secondFileOfFirstRow] = await insertMediaFiles(db.client(), {
			libraryId: firstFile.libraryId,
			metadataId: firstFile.metadataId,
			episodeId: firstFile.episodeId,
			filePath: "/tv/show-1/S01E01-v2.mkv",
			fileName: "S01E01-v2.mkv",
			duration: 1000,
		});
		if (!secondFileOfFirstRow) throw new Error("Expected the insert to return a media file");
		const secondFileOfFirst = secondFileOfFirstRow.id;
		await seedProgress(firstEpisode, { position: 1000, completed: true, updatedAt: new Date("2026-01-01T00:00:00Z") });
		await seedProgress(secondFileOfFirst, { position: 200, updatedAt: new Date("2026-01-03T00:00:00Z") });
		await seedProgress(secondEpisode, { position: 1000, completed: true, updatedAt: new Date("2026-01-01T00:00:00Z") });

		const result = await createService().getWatchStatuses(["show-1"], "profile-1");

		expect(result.statuses).toEqual([{ metadataId: "show-1", status: "in_progress", progressPercent: 50 }]);
	});

	test("treats a saved position in the end credits as watched", async () => {
		const fileId = await seedMovie();
		await seedProgress(fileId, { position: 900 });

		const result = await createService().getWatchStatuses(["meta-1"], "profile-1");

		expect(result.statuses).toEqual([{ metadataId: "meta-1", status: "watched", progressPercent: null }]);
	});

	test("reports a started movie without a known duration with no percentage", async () => {
		const fileId = await seedMovie();
		await insertPlaybackProgress(db.client(), {
			profileId: "profile-1",
			mediaFileId: fileId,
			position: 10,
			duration: 0,
			completed: false,
			audioStreamIndex: null,
			subtitleId: null,
			dismissedAt: null,
		});

		const result = await createService().getWatchStatuses(["meta-1"], "profile-1");

		expect(result.statuses).toEqual([{ metadataId: "meta-1", status: "in_progress", progressPercent: null }]);
	});

	test("leaves a series watched when only its special is unwatched", async () => {
		const files = await seedShow("show-specials", [{ number: 1 }, { number: 2 }, { number: 99, type: "special" }]);
		await seedProgress(files.get(1) ?? "", { position: 1000, completed: true });
		await seedProgress(files.get(2) ?? "", { position: 1000, completed: true });

		const result = await createService().getWatchStatuses(["show-specials"], "profile-1");

		expect(result.statuses).toEqual([{ metadataId: "show-specials", status: "watched", progressPercent: null }]);
	});

	test("ignores a special in progress for the series status", async () => {
		const files = await seedShow("show-special-progress", [{ number: 1 }, { number: 99, type: "special" }]);
		await seedProgress(files.get(99) ?? "", { position: 500 });

		const result = await createService().getWatchStatuses(["show-special-progress"], "profile-1");

		expect(result.statuses).toEqual([{ metadataId: "show-special-progress", status: "unwatched", progressPercent: null }]);
	});

	test("does not count a regular episode that has no media file", async () => {
		const files = await seedShow("show-no-file", [{ number: 1 }, { number: 2, withFile: false }]);
		await seedProgress(files.get(1) ?? "", { position: 1000, completed: true });

		const result = await createService().getWatchStatuses(["show-no-file"], "profile-1");

		expect(result.statuses).toEqual([{ metadataId: "show-no-file", status: "watched", progressPercent: null }]);
	});

	test("ignores progress saved under another profile", async () => {
		const fileId = await seedMovie();
		await insertProfiles(db.client(), { id: "profile-2", userId: "user-1", name: "Other" });
		await seedProgress(fileId, { position: 1000, completed: true, profileId: "profile-2" });
		const service = createService();

		expect((await service.getWatchStatuses(["meta-1"], "profile-1")).statuses).toEqual([
			{ metadataId: "meta-1", status: "unwatched", progressPercent: null },
		]);
		expect((await service.getWatchStatuses(["meta-1"], "profile-2")).statuses).toEqual([
			{ metadataId: "meta-1", status: "watched", progressPercent: null },
		]);
	});

	test("answers five hundred ids in request order", async () => {
		const ids = Array.from({ length: 500 }, (_, index) => `missing-${index}`);

		const result = await createService().getWatchStatuses(ids, "profile-1");

		expect(result.statuses).toHaveLength(500);
		expect(result.statuses[0]).toEqual({ metadataId: "missing-0", status: "unwatched", progressPercent: null });
		expect(result.statuses[499]).toEqual({ metadataId: "missing-499", status: "unwatched", progressPercent: null });
	});
});

describe("playback completion events", () => {
	const unsubscribers: Array<() => void> = [];
	const received: unknown[] = [];

	beforeEach(() => {
		received.length = 0;
		unsubscribers.push(
			pluginEventBus.on("test", "playback.completed", (payload) => {
				received.push(payload);
			}),
		);
	});

	afterEach(() => {
		for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
	});

	test("publishes playback.completed with the session identity after the progress is committed", async () => {
		const fileId = await seedMovie();

		await createService().updatePlaybackProgress(fileId, { position: 1000 }, "profile-1", {
			sessionId: "session-1",
			userId: "user-1",
			isAutomated: true,
		});

		expect(received).toEqual([
			expect.objectContaining({
				sessionId: "session-1",
				mediaFileId: fileId,
				profileId: "profile-1",
				userId: "user-1",
				position: 1000,
				isAutomated: true,
				payloadVersion: 1,
			}),
		]);
		expect(await storedProgress()).toEqual([expect.objectContaining({ mediaFileId: fileId, completed: true })]);
	});

	test("does not republish completion for an already completed file", async () => {
		const fileId = await seedMovie();
		await seedProgress(fileId, { position: 1000, completed: true });

		await createService().updatePlaybackProgress(fileId, { position: 1000 }, "profile-1", { sessionId: "session-1" });

		expect(received).toEqual([]);
	});

	test("does not publish completion when the write has no playback session", async () => {
		const fileId = await seedMovie();

		await createService().updatePlaybackProgress(fileId, { position: 1000 }, "profile-1");

		expect(received).toEqual([]);
	});
});

describe("playback progress service: playback events", () => {
	test("records a stop event with the session identity and literal progress values", async () => {
		const fileId = await seedMovie();

		await createService().updatePlaybackProgress(fileId, { position: 600 }, "profile-1", {
			sessionId: "session-1",
			eventKind: "stop",
			isAutomated: false,
		});

		expect(await storedEvents()).toEqual([
			expect.objectContaining({
				profileId: "profile-1",
				mediaFileId: fileId,
				metadataId: "meta-1",
				sessionId: "session-1",
				eventKind: "stop",
				position: 600,
				duration: 1000,
				isAutomated: false,
			}),
		]);
	});

	test("records exactly one completion event when a title finishes", async () => {
		const fileId = await seedMovie();
		const service = createService();

		await service.updatePlaybackProgress(fileId, { position: 1000 }, "profile-1", { sessionId: "session-1", isAutomated: true });
		await service.updatePlaybackProgress(fileId, { position: 1000 }, "profile-1", { sessionId: "session-1" });

		expect(await storedEvents()).toEqual([
			expect.objectContaining({ eventKind: "complete", sessionId: "session-1", position: 1000, isAutomated: true }),
		]);
	});

	test("does not record an event for a heartbeat before the title finishes", async () => {
		const fileId = await seedMovie();

		await createService().updatePlaybackProgress(fileId, { position: 600 }, "profile-1", { sessionId: "session-1" });

		expect(await storedEvents()).toEqual([]);
	});

	test("does not record an event when the progress write fails", async () => {
		const fileId = await seedMovie();
		stubs.push(stubMethod(playbackRepository, "upsertProgress", () => Promise.reject(new Error("progress write failed"))));

		await expect(
			createService().updatePlaybackProgress(fileId, { position: 600 }, "profile-1", {
				sessionId: "session-1",
				eventKind: "stop",
			}),
		).rejects.toMatchObject({ category: "internal" });

		expect(await storedEvents()).toEqual([]);
	});

	test("a stop already recorded for the session prevents a completion event", async () => {
		const fileId = await seedMovie();
		await db.client().insert(schema.playbackEvents).values({
			id: "stop-1",
			profileId: "profile-1",
			mediaFileId: fileId,
			metadataId: "meta-1",
			sessionId: "session-1",
			eventKind: "stop",
			position: 600,
			duration: 1000,
		});

		await expect(
			createService().updatePlaybackProgress(fileId, { position: 1000 }, "profile-1", { sessionId: "session-1" }),
		).resolves.toEqual({ success: true });

		expect(await storedEvents()).toEqual([expect.objectContaining({ id: "stop-1", eventKind: "stop" })]);
		expect(await storedProgress()).toEqual([expect.objectContaining({ mediaFileId: fileId, completed: true })]);
	});
});
