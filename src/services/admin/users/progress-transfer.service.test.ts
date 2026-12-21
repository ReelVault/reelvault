import { expect, test } from "bun:test";

import {
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertMovies,
	insertPlaybackProgress,
	insertProfiles,
	insertVerifiedUser,
	insertWatchedHistory,
	selectAdminAuditLogs,
	selectPlaybackProgress,
	selectWatchedHistory,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { previewSeriesProgressTransfer, transferSeriesProgress } from "./progress-transfer.service";

const db = useTestDatabase();

async function seed(): Promise<{ libraryId: string }> {
	await insertVerifiedUser(db.client(), "user-1", "Owner");
	await insertVerifiedUser(db.client(), "user-2", "Other");
	await insertVerifiedUser(db.client(), "admin-1", "Admin");
	await insertProfiles(db.client(), { id: "source", userId: "user-1", name: "Source" });
	await insertProfiles(db.client(), { id: "target", userId: "user-1", name: "Target" });
	await insertProfiles(db.client(), { id: "foreign", userId: "user-2", name: "Foreign" });
	const [library] = await insertLibraries(db.client(), { name: "Shows", type: "tv_shows" });
	const [movieLibrary] = await insertLibraries(db.client(), { name: "Movies", type: "movies" });
	if (!(library && movieLibrary)) throw new Error("Expected the libraries to be inserted");
	await insertMetadata(db.client(), { id: "show", stableKey: "show", title: "Show", type: "tv_show", releaseDate: "2020-01-01" });
	await insertMetadata(db.client(), { id: "movie", stableKey: "movie", title: "Movie", type: "movie", releaseDate: "2020-01-01" });
	await insertMovies(db.client(), [
		{ id: "show-entry", stableKey: "show-entry", metadataId: "show" },
		{ id: "movie-entry", stableKey: "movie-entry", metadataId: "movie" },
	]);
	await insertMediaFiles(db.client(), [
		{ id: "file-1", libraryId: library.id, metadataId: "show", movieId: "show-entry", filePath: "/media/show/1.mkv", fileName: "1.mkv" },
		{ id: "file-2", libraryId: library.id, metadataId: "show", movieId: "show-entry", filePath: "/media/show/2.mkv", fileName: "2.mkv" },
		{
			id: "movie-file",
			libraryId: movieLibrary.id,
			metadataId: "movie",
			movieId: "movie-entry",
			filePath: "/media/movie.mkv",
			fileName: "movie.mkv",
		},
	]);

	return { libraryId: library.id };
}

function progress(profileId: string, fileId: string, position: number, updatedAt: string) {
	return {
		id: `${profileId}-${fileId}`,
		profileId,
		mediaFileId: fileId,
		position,
		duration: 100,
		completed: false,
		createdAt: new Date("2026-01-01T00:00:00.000Z"),
		updatedAt: new Date(updatedAt),
	};
}

function history(profileId: string, fileId: string, id: string, watchedAt: string) {
	return {
		id,
		profileId,
		mediaFileId: fileId,
		durationWatched: 90,
		isFullWatch: true,
		watchedAt: new Date(watchedAt),
	};
}

const input = { userId: "user-1", sourceProfileId: "source", targetProfileId: "target", metadataId: "show", mode: "copy" } as const;

test("copies progress and history to the target without touching the source", async () => {
	await seed();
	await insertPlaybackProgress(db.client(), [
		progress("source", "file-1", 30, "2026-01-03T10:00:00.000Z"),
		progress("source", "file-2", 60, "2026-01-03T10:00:00.000Z"),
	]);
	await insertWatchedHistory(db.client(), [
		history("source", "file-1", "source-h1", "2026-01-01T10:00:00.000Z"),
		history("source", "file-2", "source-h2", "2026-01-02T10:00:00.000Z"),
	]);

	const result = await transferSeriesProgress(input);

	expect(result.counts).toEqual({
		progressCopied: 2,
		progressUpdated: 0,
		progressSkipped: 0,
		historyCopied: 2,
		historyUpdated: 0,
		historySkipped: 0,
		sourceProgressDeleted: 0,
		sourceHistoryDeleted: 0,
	});
	const allProgress = await selectPlaybackProgress(db.client());
	expect(
		allProgress
			.filter((row) => row.profileId === "target")
			.map((row) => [row.mediaFileId, row.position])
			.toSorted((left, right) => String(left[0]).localeCompare(String(right[0]))),
	).toEqual([
		["file-1", 30],
		["file-2", 60],
	]);
	expect(allProgress.filter((row) => row.profileId === "source")).toHaveLength(2);
	expect((await selectWatchedHistory(db.client())).filter((row) => row.profileId === "target")).toHaveLength(2);
	expect((await selectWatchedHistory(db.client())).filter((row) => row.profileId === "source")).toHaveLength(2);
});

test("move deletes the source progress and history rows", async () => {
	await seed();
	await insertPlaybackProgress(db.client(), [progress("source", "file-1", 30, "2026-01-03T10:00:00.000Z")]);
	await insertWatchedHistory(db.client(), [history("source", "file-1", "source-h1", "2026-01-01T10:00:00.000Z")]);

	const result = await transferSeriesProgress({ ...input, mode: "move" });

	expect(result.counts.sourceProgressDeleted).toBe(1);
	expect(result.counts.sourceHistoryDeleted).toBe(1);
	expect((await selectPlaybackProgress(db.client())).map((row) => [row.profileId, row.position])).toEqual([["target", 30]]);
	expect((await selectWatchedHistory(db.client())).map((row) => row.profileId)).toEqual(["target"]);
});

test("same-day viewing collisions keep the newest watched date", async () => {
	await seed();
	await insertPlaybackProgress(db.client(), [
		progress("source", "file-1", 30, "2026-01-01T10:00:00.000Z"),
		progress("source", "file-2", 70, "2026-01-05T10:00:00.000Z"),
		progress("target", "file-1", 90, "2026-01-04T10:00:00.000Z"),
		progress("target", "file-2", 10, "2026-01-02T10:00:00.000Z"),
	]);
	await insertWatchedHistory(db.client(), [
		history("source", "file-1", "source-h-old", "2026-01-01T08:00:00.000Z"),
		history("target", "file-1", "target-h-new", "2026-01-01T18:00:00.000Z"),
		history("source", "file-2", "source-h-new", "2026-01-02T18:00:00.000Z"),
		history("target", "file-2", "target-h-old", "2026-01-02T08:00:00.000Z"),
	]);

	const result = await transferSeriesProgress(input);

	expect(result.counts).toMatchObject({
		progressUpdated: 1,
		progressSkipped: 1,
		historyUpdated: 1,
		historySkipped: 1,
	});
	const target = (await selectPlaybackProgress(db.client())).filter((row) => row.profileId === "target");
	expect(
		target.map((row) => [row.mediaFileId, row.position]).toSorted((left, right) => String(left[0]).localeCompare(String(right[0]))),
	).toEqual([
		["file-1", 90],
		["file-2", 70],
	]);
	const historyRows = await selectWatchedHistory(db.client());
	expect(historyRows.find((row) => row.id === "target-h-new")?.watchedAt.toISOString()).toBe("2026-01-01T18:00:00.000Z");
	expect(historyRows.find((row) => row.id === "target-h-old")?.watchedAt.toISOString()).toBe("2026-01-02T18:00:00.000Z");
});

test("preview reports the counts and writes nothing", async () => {
	await seed();
	await insertPlaybackProgress(db.client(), [progress("source", "file-1", 30, "2026-01-03T10:00:00.000Z")]);
	await insertWatchedHistory(db.client(), [history("source", "file-1", "source-h1", "2026-01-01T10:00:00.000Z")]);
	const progressBefore = await selectPlaybackProgress(db.client());
	const historyBefore = await selectWatchedHistory(db.client());

	const preview = await previewSeriesProgressTransfer({ ...input, mode: "move" });

	expect(preview).toMatchObject({
		dryRun: true,
		collisionRule: "newest_watched_at_wins",
		counts: {
			progressCopied: 1,
			historyCopied: 1,
			sourceProgressDeleted: 1,
			sourceHistoryDeleted: 1,
		},
	});
	expect(await selectPlaybackProgress(db.client())).toEqual(progressBefore);
	expect(await selectWatchedHistory(db.client())).toEqual(historyBefore);
});

test("refuses a transfer to the same profile", async () => {
	await seed();

	await expect(transferSeriesProgress({ ...input, targetProfileId: "source" })).rejects.toMatchObject({
		category: "validation",
		code: "progress_transfer.same_profile",
	});
});

test("refuses a profile owned by another account", async () => {
	await seed();

	await expect(transferSeriesProgress({ ...input, targetProfileId: "foreign" })).rejects.toMatchObject({
		category: "not_found",
		code: "progress_transfer.foreign_profile",
	});
});

test("refuses a metadata row that is not a series", async () => {
	await seed();

	await expect(transferSeriesProgress({ ...input, metadataId: "movie" })).rejects.toMatchObject({
		category: "not_found",
		code: "progress_transfer.foreign_series",
	});
});

test("refuses a source profile with no series progress", async () => {
	await seed();
	await insertPlaybackProgress(db.client(), [progress("source", "movie-file", 30, "2026-01-03T10:00:00.000Z")]);

	await expect(previewSeriesProgressTransfer(input)).rejects.toMatchObject({
		category: "validation",
		code: "progress_transfer.no_progress",
	});
});

test("audits the source, target and counts of a transfer", async () => {
	await seed();
	await insertPlaybackProgress(db.client(), [progress("source", "file-1", 30, "2026-01-03T10:00:00.000Z")]);
	await insertWatchedHistory(db.client(), [history("source", "file-1", "source-h1", "2026-01-01T10:00:00.000Z")]);

	await transferSeriesProgress({ ...input, mode: "move" }, { actorUserId: "admin-1" });

	await waitFor(async () => (await selectAdminAuditLogs(db.client())).length > 0);
	const [entry] = await selectAdminAuditLogs(db.client());
	expect(entry).toMatchObject({
		actorUserId: "admin-1",
		action: "update",
		resourceType: "series_progress_transfer",
		resourceId: "show",
	});
	expect(JSON.parse(entry?.afterJson ?? "{}")).toMatchObject({
		sourceProfileId: "source",
		targetProfileId: "target",
		mode: "move",
		counts: { progressCopied: 1, historyCopied: 1, sourceProgressDeleted: 1, sourceHistoryDeleted: 1 },
	});
});
