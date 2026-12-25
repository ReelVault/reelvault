import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertPlaybackProgress,
	insertProfiles,
	insertSeasons,
	insertVerifiedUser,
	insertWatchedHistory,
	selectPlaybackProgress,
	selectWatchedHistory,
} from "../../../tests/helpers/rows.fixture";
import { type NewHistoryRow, type NewProgressRow, updateHistoryRows, updateProgressRows } from "./series-progress-transfer.repository";

/** Test database with statement counting enabled, for the write-batching assertions. */
function useCountedTestDatabase() {
	let active: DatabaseFactory | undefined;
	let tempDir = "";
	const restoreSpies: Array<() => void> = [];

	function requireActive(): DatabaseFactory {
		if (active === undefined) throw new Error("The test database is only available inside a test");

		return active;
	}

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-counted-transfer-"));
		const created = new DatabaseFactory(join(tempDir, "test.sqlite"), { queryStats: true });
		created.migrate();
		active = created;
		const clientSpy = spyOn(databaseFactory, "getClient").mockImplementation((options) => requireActive().getClient(options));
		const txSpy = spyOn(databaseFactory, "transaction").mockImplementation((callback, options) =>
			requireActive().transaction(callback, options),
		);
		restoreSpies.push(
			() => clientSpy.mockRestore(),
			() => txSpy.mockRestore(),
		);
	});

	afterEach(() => {
		for (const restore of restoreSpies.splice(0)) restore();
		active = undefined;
		removeTreeSync(tempDir);
	});

	return {
		client: () => requireActive().getClient(),
		statements: () => requireActive().getQueryStats().queryCount,
		reset: () => requireActive().resetQueryStats(),
	};
}

const db = useCountedTestDatabase();

const USER_ID = "transfer-user";
const SOURCE_PROFILE = "transfer-source";
const TARGET_PROFILE = "transfer-target";
const LIBRARY_ID = "transfer-library";
const METADATA_ID = "transfer-series";
const UPDATED_AT = new Date("2026-06-01T12:00:00.000Z");
const SEEDED_AT = new Date("2026-01-01T00:00:00.000Z");
const WATCHED_BASE = Date.UTC(2026, 4, 31, 20, 0, 0);
const ROW_COUNT = 200;
const FILE_IDS = Array.from({ length: ROW_COUNT }, (_, index) => `mf-transfer-${String(index).padStart(3, "0")}`);

/** The exact values the transfer must write, fixed here rather than derived from the repository. */
const EXPECTED_PROGRESS = FILE_IDS.map((mediaFileId, index) => ({
	mediaFileId,
	position: 100 + index * 7,
	duration: 2400 + index,
	completed: index % 3 === 0,
	audioStreamIndex: index % 2 === 0 ? 1 : null,
	subtitleId: index % 4 === 0 ? `sub-${index}` : null,
}));
const EXPECTED_HISTORY = FILE_IDS.map((mediaFileId, index) => ({
	mediaFileId,
	durationWatched: 300 + index,
	isFullWatch: index % 5 === 0,
	watchedAt: new Date(WATCHED_BASE + index * 60_000),
}));

async function seedTargetRows(): Promise<void> {
	await insertVerifiedUser(db.client(), USER_ID, "Owner");
	await insertProfiles(db.client(), [
		{ id: SOURCE_PROFILE, userId: USER_ID, name: "Source" },
		{ id: TARGET_PROFILE, userId: USER_ID, name: "Target" },
	]);
	await insertLibraries(db.client(), [{ id: LIBRARY_ID, name: "Series", type: "tv_shows" }]);
	await insertMetadata(db.client(), [
		{ id: METADATA_ID, stableKey: "series:transfer", title: "Series", type: "tv_show", releaseDate: "2020-01-01" },
	]);
	await insertSeasons(db.client(), [{ id: "season-transfer", stableKey: "season:transfer-1", metadataId: METADATA_ID, seasonNumber: 1 }]);
	const episodes = await insertEpisodes(
		db.client(),
		FILE_IDS.map((_, index) => ({
			id: `episode-transfer-${index}`,
			stableKey: `episode:transfer-${index}`,
			seasonId: "season-transfer",
			episodeNumber: index + 1,
		})),
	);
	await insertMediaFiles(
		db.client(),
		FILE_IDS.map((id, index) => ({
			id,
			libraryId: LIBRARY_ID,
			metadataId: METADATA_ID,
			episodeId: episodes[index]?.id,
			filePath: `/series/episode-${index}.mkv`,
			fileName: `episode-${index}.mkv`,
		})),
	);
	await insertPlaybackProgress(
		db.client(),
		FILE_IDS.map((mediaFileId, index) => ({
			id: `progress-target-${index}`,
			profileId: TARGET_PROFILE,
			mediaFileId,
			position: 0,
			duration: 0,
			completed: false,
			audioStreamIndex: null,
			subtitleId: null,
			createdAt: SEEDED_AT,
			updatedAt: SEEDED_AT,
		})),
	);
	await insertWatchedHistory(
		db.client(),
		FILE_IDS.map((mediaFileId, index) => ({
			id: `history-target-${index}`,
			profileId: TARGET_PROFILE,
			mediaFileId,
			durationWatched: null,
			isFullWatch: false,
			watchedAt: SEEDED_AT,
			createdAt: SEEDED_AT,
			updatedAt: SEEDED_AT,
		})),
	);
}

test("a 200-row transfer writes every literal in four 100-row statements and keeps one transaction", async () => {
	await seedTargetRows();
	const progressUpdates: Array<{ id: string; values: NewProgressRow }> = EXPECTED_PROGRESS.map((values, index) => ({
		id: `progress-target-${index}`,
		values,
	}));
	const historyUpdates: Array<{ id: string; values: NewHistoryRow }> = EXPECTED_HISTORY.map((values, index) => ({
		id: `history-target-${index}`,
		values,
	}));

	db.reset();
	await databaseFactory.transaction(async (tx) => {
		await updateProgressRows(progressUpdates, UPDATED_AT, tx);
		await updateHistoryRows(historyUpdates, UPDATED_AT, tx);
	});
	const statements = db.statements();

	const progress = await selectPlaybackProgress(db.client());
	const history = await selectWatchedHistory(db.client());
	const progressByFile = new Map(
		progress.map((row) => [
			row.mediaFileId,
			{
				mediaFileId: row.mediaFileId,
				position: row.position,
				duration: row.duration,
				completed: row.completed,
				audioStreamIndex: row.audioStreamIndex,
				subtitleId: row.subtitleId,
				updatedAt: row.updatedAt,
			},
		]),
	);
	const historyByFile = new Map(
		history.map((row) => [
			row.mediaFileId,
			{
				mediaFileId: row.mediaFileId,
				durationWatched: row.durationWatched,
				isFullWatch: row.isFullWatch,
				watchedAt: row.watchedAt,
				updatedAt: row.updatedAt,
			},
		]),
	);

	expect(progress).toHaveLength(200);
	expect(history).toHaveLength(200);
	expect(FILE_IDS.map((id) => progressByFile.get(id))).toEqual(EXPECTED_PROGRESS.map((row) => ({ ...row, updatedAt: UPDATED_AT })));
	expect(FILE_IDS.map((id) => historyByFile.get(id))).toEqual(EXPECTED_HISTORY.map((row) => ({ ...row, updatedAt: UPDATED_AT })));
	// 200 rows per method at the 100-row CASE cap: two statements each.
	expect(statements).toBe(4);
});

/** Stored progress fields for the given row ids, in the given order. */
async function progressFieldsByIds(ids: readonly string[]) {
	const byId = new Map((await selectPlaybackProgress(db.client())).map((row) => [row.id, row]));

	return ids.map((id) => {
		const row = byId.get(id);

		return (
			row && {
				mediaFileId: row.mediaFileId,
				position: row.position,
				duration: row.duration,
				completed: row.completed,
				audioStreamIndex: row.audioStreamIndex,
				subtitleId: row.subtitleId,
				updatedAt: row.updatedAt,
			}
		);
	});
}

/** Stored history fields for the given row ids, in the given order. */
async function historyFieldsByIds(ids: readonly string[]) {
	const byId = new Map((await selectWatchedHistory(db.client())).map((row) => [row.id, row]));

	return ids.map((id) => {
		const row = byId.get(id);

		return (
			row && {
				mediaFileId: row.mediaFileId,
				durationWatched: row.durationWatched,
				isFullWatch: row.isFullWatch,
				watchedAt: row.watchedAt,
				updatedAt: row.updatedAt,
			}
		);
	});
}

test("a 101-row progress update runs as two 100-row statements in one transaction", async () => {
	await seedTargetRows();
	const updates: Array<{ id: string; values: NewProgressRow }> = EXPECTED_PROGRESS.slice(0, 101).map((values, index) => ({
		id: `progress-target-${index}`,
		values,
	}));

	db.reset();
	await databaseFactory.transaction(async (tx) => {
		await updateProgressRows(updates, UPDATED_AT, tx);
	});
	const statements = db.statements();

	expect(await progressFieldsByIds(["progress-target-0", "progress-target-99", "progress-target-100", "progress-target-101"])).toEqual([
		{
			mediaFileId: "mf-transfer-000",
			position: 100,
			duration: 2400,
			completed: true,
			audioStreamIndex: 1,
			subtitleId: "sub-0",
			updatedAt: UPDATED_AT,
		},
		{
			mediaFileId: "mf-transfer-099",
			position: 793,
			duration: 2499,
			completed: true,
			audioStreamIndex: null,
			subtitleId: null,
			updatedAt: UPDATED_AT,
		},
		{
			mediaFileId: "mf-transfer-100",
			position: 800,
			duration: 2500,
			completed: false,
			audioStreamIndex: 1,
			subtitleId: "sub-100",
			updatedAt: UPDATED_AT,
		},
		{
			mediaFileId: "mf-transfer-101",
			position: 0,
			duration: 0,
			completed: false,
			audioStreamIndex: null,
			subtitleId: null,
			updatedAt: SEEDED_AT,
		},
	]);
	expect(statements).toBe(2);
});

test("a 101-row history update runs as two 100-row statements in one transaction", async () => {
	await seedTargetRows();
	const updates: Array<{ id: string; values: NewHistoryRow }> = EXPECTED_HISTORY.slice(0, 101).map((values, index) => ({
		id: `history-target-${index}`,
		values,
	}));

	db.reset();
	await databaseFactory.transaction(async (tx) => {
		await updateHistoryRows(updates, UPDATED_AT, tx);
	});
	const statements = db.statements();

	expect(await historyFieldsByIds(["history-target-0", "history-target-99", "history-target-100", "history-target-101"])).toEqual([
		{ mediaFileId: "mf-transfer-000", durationWatched: 300, isFullWatch: true, watchedAt: new Date(WATCHED_BASE), updatedAt: UPDATED_AT },
		{
			mediaFileId: "mf-transfer-099",
			durationWatched: 399,
			isFullWatch: false,
			watchedAt: new Date(WATCHED_BASE + 99 * 60_000),
			updatedAt: UPDATED_AT,
		},
		{
			mediaFileId: "mf-transfer-100",
			durationWatched: 400,
			isFullWatch: true,
			watchedAt: new Date(WATCHED_BASE + 100 * 60_000),
			updatedAt: UPDATED_AT,
		},
		{ mediaFileId: "mf-transfer-101", durationWatched: null, isFullWatch: false, watchedAt: SEEDED_AT, updatedAt: SEEDED_AT },
	]);
	expect(statements).toBe(2);
});

test("keeps the first values for a repeated progress id within one block", async () => {
	await seedTargetRows();
	const updates: Array<{ id: string; values: NewProgressRow }> = [
		...EXPECTED_PROGRESS.map((values, index) => ({ id: `progress-target-${index}`, values })),
		{
			id: "progress-target-0",
			values: {
				mediaFileId: "mf-transfer-001",
				position: 999999,
				duration: 999999,
				completed: false,
				audioStreamIndex: 99,
				subtitleId: "late-duplicate",
			},
		},
	];

	await updateProgressRows(updates, UPDATED_AT);

	expect(await progressFieldsByIds(["progress-target-0", "progress-target-1"])).toEqual([
		{
			mediaFileId: "mf-transfer-000",
			position: 100,
			duration: 2400,
			completed: true,
			audioStreamIndex: 1,
			subtitleId: "sub-0",
			updatedAt: UPDATED_AT,
		},
		{
			mediaFileId: "mf-transfer-001",
			position: 107,
			duration: 2401,
			completed: false,
			audioStreamIndex: null,
			subtitleId: null,
			updatedAt: UPDATED_AT,
		},
	]);
});

test("keeps the first values for a repeated history id within one block", async () => {
	await seedTargetRows();
	const updates: Array<{ id: string; values: NewHistoryRow }> = [
		...EXPECTED_HISTORY.map((values, index) => ({ id: `history-target-${index}`, values })),
		{
			id: "history-target-0",
			values: {
				mediaFileId: "mf-transfer-000",
				durationWatched: 999999,
				isFullWatch: false,
				watchedAt: new Date(WATCHED_BASE + 7 * 86_400_000),
			},
		},
	];

	await updateHistoryRows(updates, UPDATED_AT);

	expect(await historyFieldsByIds(["history-target-0", "history-target-1"])).toEqual([
		{ mediaFileId: "mf-transfer-000", durationWatched: 300, isFullWatch: true, watchedAt: new Date(WATCHED_BASE), updatedAt: UPDATED_AT },
		{
			mediaFileId: "mf-transfer-001",
			durationWatched: 301,
			isFullWatch: false,
			watchedAt: new Date(WATCHED_BASE + 60_000),
			updatedAt: UPDATED_AT,
		},
	]);
});

test("lets a repeated progress id in a later block overwrite the earlier values", async () => {
	await seedTargetRows();
	const firstBlock: Array<{ id: string; values: NewProgressRow }> = EXPECTED_PROGRESS.map((values, index) => ({
		id: `progress-target-${index}`,
		values,
	}));
	const updates: Array<{ id: string; values: NewProgressRow }> = [
		...Array.from({ length: 10 }, () => firstBlock).flat(),
		{
			id: "progress-target-0",
			values: {
				mediaFileId: "mf-transfer-000",
				position: 424242,
				duration: 515151,
				completed: false,
				audioStreamIndex: null,
				subtitleId: "cross-block",
			},
		},
	];

	await updateProgressRows(updates, UPDATED_AT);

	expect(await progressFieldsByIds(["progress-target-0", "progress-target-1"])).toEqual([
		{
			mediaFileId: "mf-transfer-000",
			position: 424242,
			duration: 515151,
			completed: false,
			audioStreamIndex: null,
			subtitleId: "cross-block",
			updatedAt: UPDATED_AT,
		},
		{
			mediaFileId: "mf-transfer-001",
			position: 107,
			duration: 2401,
			completed: false,
			audioStreamIndex: null,
			subtitleId: null,
			updatedAt: UPDATED_AT,
		},
	]);
});

test("lets a repeated history id in a later block overwrite the earlier values", async () => {
	await seedTargetRows();
	const firstBlock: Array<{ id: string; values: NewHistoryRow }> = EXPECTED_HISTORY.map((values, index) => ({
		id: `history-target-${index}`,
		values,
	}));
	const updates: Array<{ id: string; values: NewHistoryRow }> = [
		...Array.from({ length: 10 }, () => firstBlock).flat(),
		{
			id: "history-target-0",
			values: {
				mediaFileId: "mf-transfer-000",
				durationWatched: 654321,
				isFullWatch: false,
				watchedAt: new Date(WATCHED_BASE + 7 * 86_400_000),
			},
		},
	];

	await updateHistoryRows(updates, UPDATED_AT);

	expect(await historyFieldsByIds(["history-target-0", "history-target-1"])).toEqual([
		{
			mediaFileId: "mf-transfer-000",
			durationWatched: 654321,
			isFullWatch: false,
			watchedAt: new Date(WATCHED_BASE + 7 * 86_400_000),
			updatedAt: UPDATED_AT,
		},
		{
			mediaFileId: "mf-transfer-001",
			durationWatched: 301,
			isFullWatch: false,
			watchedAt: new Date(WATCHED_BASE + 60_000),
			updatedAt: UPDATED_AT,
		},
	]);
});
