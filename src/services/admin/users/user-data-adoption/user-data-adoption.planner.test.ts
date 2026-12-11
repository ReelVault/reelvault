import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { backupManifestPath } from "@/services/admin/database/backup-manifest.utils";
import { insertMovieMediaFile } from "../../../../../tests/helpers/media.fixture";
import {
	insertProfiles,
	insertVerifiedUser,
	selectPlaybackProgress,
	selectProfilePreferenceOverrides,
	selectProfileStreamPrefs,
	selectWatchedHistory,
	selectWatchlist,
} from "../../../../../tests/helpers/rows.fixture";
import { useTempDir } from "../../../../../tests/helpers/temp-dir.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { planUserDataAdoption } from "./user-data-adoption.planner";
import {
	BACKUP_MTIME,
	BACKUP_PROGRESS_ID,
	BACKUP_RATING_ID,
	BACKUP_SIZE,
	BACKUP_SOURCE_PROFILE,
	BACKUP_SOURCE_USER,
	BACKUP_STABLE_KEY,
	createAdoptionBackup,
} from "./user-data-adoption.planner.fixture";
import {
	ADOPTION_CODES,
	USER_DATA_ADOPTION_FORMAT,
	USER_DATA_ADOPTION_FORMAT_VERSION,
	type UserDataAdoptionManifest,
} from "./user-data-adoption.types";

const TARGET_USER = "adoption-owner";
const TARGET_PROFILE = "adoption-target-profile";
const TARGET_METADATA = "adoption-target-meta";
const TARGET_PATH = "/new/media/episode.mkv";

const { client, sqlite } = useTestDatabase();
const tempDir = useTempDir("rv-adoption-planner-");

function manifestFor(backupPath: string, pathRemap?: ReadonlyArray<{ from: string; to: string }>): UserDataAdoptionManifest {
	return {
		format: USER_DATA_ADOPTION_FORMAT,
		formatVersion: USER_DATA_ADOPTION_FORMAT_VERSION,
		sourceBackup: backupPath,
		owners: [
			{
				sourceUserId: BACKUP_SOURCE_USER,
				targetUserId: TARGET_USER,
				profiles: [{ sourceProfileId: BACKUP_SOURCE_PROFILE, targetProfileId: TARGET_PROFILE }],
			},
		],
		...(pathRemap ? { pathRemap } : {}),
	};
}

async function seedTarget(filePath: string = TARGET_PATH): Promise<string> {
	await insertVerifiedUser(client(), TARGET_USER, "Target");
	await insertProfiles(client(), [{ id: TARGET_PROFILE, userId: TARGET_USER, name: "Target" }]);
	const mediaFileId = await insertMovieMediaFile(client(), filePath, TARGET_METADATA);
	await client().update(schema.metadata).set({ stableKey: BACKUP_STABLE_KEY }).where(eq(schema.metadata.id, TARGET_METADATA));
	await client()
		.update(schema.mediaFiles)
		.set({ size: BACKUP_SIZE, sourceMtimeMs: BACKUP_MTIME })
		.where(eq(schema.mediaFiles.id, mediaFileId));

	return mediaFileId;
}

test("resolves a rating through the exact source stable key and target metadata id", async () => {
	const backupPath = await createAdoptionBackup(tempDir(), { filePath: TARGET_PATH });
	await seedTarget();

	const { plan, rows } = await planUserDataAdoption(manifestFor(backupPath));

	expect(plan.items).toContainEqual({ kind: "rating", sourceId: BACKUP_RATING_ID, status: "adopted" });
	const rating = rows.find((row) => row.kind === "rating");
	expect(rating?.targetProfileId).toBe(TARGET_PROFILE);
	expect(rating?.values).toEqual({
		profileId: TARGET_PROFILE,
		metadataId: TARGET_METADATA,
		rating: 2,
		ratingValue: 9,
	});
});

test("resolves a video only after the explicit path remap matches size and mtime", async () => {
	const mediaFileId = await seedTarget();
	const backupPath = await createAdoptionBackup(tempDir());

	const remapped = await planUserDataAdoption(manifestFor(backupPath, [{ from: "/old", to: "/new" }]));
	const progress = remapped.rows.find((row) => row.kind === "progress");
	expect(progress?.values).toMatchObject({ profileId: TARGET_PROFILE, mediaFileId });
	const history = remapped.rows.find((row) => row.kind === "history");
	expect(history?.values).toMatchObject({ profileId: TARGET_PROFILE, mediaFileId });

	const unchanged = await planUserDataAdoption(manifestFor(backupPath));
	expect(unchanged.plan.items).toContainEqual({
		kind: "progress",
		sourceId: BACKUP_PROGRESS_ID,
		status: "conflict",
		code: ADOPTION_CODES.mediaMissing,
	});
});

test("refuses a source profile owned by someone other than the mapped owner", async () => {
	const backupPath = await createAdoptionBackup(tempDir(), { profileUserId: "another-user" });
	await seedTarget();

	const { plan, rows } = await planUserDataAdoption(manifestFor(backupPath));

	expect(plan.items).toContainEqual({
		kind: "rating",
		sourceId: BACKUP_SOURCE_PROFILE,
		status: "conflict",
		code: ADOPTION_CODES.profileMissing,
	});
	expect(rows).toEqual([]);
});

test("reports a media conflict when one path maps to several matching target files", async () => {
	const mediaFileId = await seedTarget();
	sqlite().run("DROP INDEX media_files_path_unlinked_unique");
	const secondFileId = await insertMovieMediaFile(client(), TARGET_PATH, "adoption-second-meta");
	await client()
		.update(schema.mediaFiles)
		.set({ size: BACKUP_SIZE, sourceMtimeMs: BACKUP_MTIME })
		.where(eq(schema.mediaFiles.id, secondFileId));
	const backupPath = await createAdoptionBackup(tempDir(), { filePath: TARGET_PATH });

	const { plan, rows } = await planUserDataAdoption(manifestFor(backupPath));

	expect(mediaFileId).not.toBe(secondFileId);
	expect(plan.items).toContainEqual({
		kind: "progress",
		sourceId: BACKUP_PROGRESS_ID,
		status: "conflict",
		code: ADOPTION_CODES.mediaConflict,
	});
	expect(rows.some((row) => row.kind === "history")).toBe(false);
});

test("reports an existing target row as already exists", async () => {
	const backupPath = await createAdoptionBackup(tempDir(), { filePath: TARGET_PATH });
	await seedTarget();
	await client().insert(schema.userRatings).values({ profileId: TARGET_PROFILE, metadataId: TARGET_METADATA, rating: 1, ratingValue: 5 });

	const { plan, rows } = await planUserDataAdoption(manifestFor(backupPath));

	expect(plan.items).toContainEqual({
		kind: "rating",
		sourceId: BACKUP_RATING_ID,
		status: "conflict",
		code: ADOPTION_CODES.alreadyExists,
	});
	expect(rows.some((row) => row.kind === "rating")).toBe(false);
});

test("refuses a target profile that does not belong to the mapped target user", async () => {
	const backupPath = await createAdoptionBackup(tempDir());
	await seedTarget();
	const wrongOwner: UserDataAdoptionManifest = {
		format: USER_DATA_ADOPTION_FORMAT,
		formatVersion: USER_DATA_ADOPTION_FORMAT_VERSION,
		sourceBackup: backupPath,
		owners: [
			{
				sourceUserId: BACKUP_SOURCE_USER,
				targetUserId: "another-user",
				profiles: [{ sourceProfileId: BACKUP_SOURCE_PROFILE, targetProfileId: TARGET_PROFILE }],
			},
		],
	};

	const { plan, rows } = await planUserDataAdoption(wrongOwner);

	expect(plan.items).toContainEqual({
		kind: "rating",
		sourceId: TARGET_PROFILE,
		status: "conflict",
		code: ADOPTION_CODES.profileMissing,
	});
	expect(rows).toEqual([]);
});

test("reports a metadata conflict when two target rows share the source stable key", async () => {
	const backupPath = await createAdoptionBackup(tempDir(), { filePath: TARGET_PATH });
	await seedTarget();
	// A legacy catalog can carry duplicate stable keys; the schema's unique index hides that case otherwise.
	sqlite().run("DROP INDEX metadata_stable_key_idx");
	await client().insert(schema.metadata).values({
		id: "adoption-duplicate-meta",
		stableKey: BACKUP_STABLE_KEY,
		title: "Another title",
		type: "movie",
		releaseDate: "2021-01-01",
	});

	const { plan, rows } = await planUserDataAdoption(manifestFor(backupPath));

	expect(plan.items).toContainEqual({
		kind: "rating",
		sourceId: BACKUP_RATING_ID,
		status: "conflict",
		code: ADOPTION_CODES.metadataConflict,
	});
	expect(rows.some((row) => row.kind === "rating")).toBe(false);
});

test("reports an unsupported item for a preference blob key this build does not know", async () => {
	const backupPath = await createAdoptionBackup(tempDir(), { preferenceKey: "futureFlag" });
	await seedTarget();

	const { plan, rows } = await planUserDataAdoption(manifestFor(backupPath));

	expect(plan.items).toContainEqual({
		kind: "preference-blob",
		sourceId: `${BACKUP_SOURCE_PROFILE}:futureFlag`,
		status: "unsupported",
		code: ADOPTION_CODES.unsupported,
	});
	expect(rows.some((row) => row.kind === "preference-blob")).toBe(false);
});

test("leaves every target user-data table untouched during a plan", async () => {
	const backupPath = await createAdoptionBackup(tempDir(), { filePath: TARGET_PATH });
	await seedTarget();

	const { plan, rows } = await planUserDataAdoption(manifestFor(backupPath));

	expect(plan.dryRun).toBe(true);
	expect(rows.length).toBe(6);
	expect(await client().select().from(schema.userRatings)).toEqual([]);
	expect(await selectWatchlist(client())).toEqual([]);
	expect(await selectWatchedHistory(client())).toEqual([]);
	expect(await selectPlaybackProgress(client())).toEqual([]);
	expect(await selectProfileStreamPrefs(client())).toEqual([]);
	expect(await selectProfilePreferenceOverrides(client())).toEqual([]);
});

test("yields one source-invalid item when the backup cannot be opened", async () => {
	const missing = join(tempDir(), "absent.sqlite");

	const { plan, rows } = await planUserDataAdoption(manifestFor(missing));

	expect(plan.items).toEqual([
		{ kind: "rating", sourceId: missing, status: "failed", code: ADOPTION_CODES.sourceInvalid, detail: "unopenable" },
	]);
	expect(rows).toEqual([]);
});

test("refuses a backup whose migration tags are newer than this build", async () => {
	const backupPath = await createAdoptionBackup(tempDir(), { extraMigrationTag: "9999_future_release" });

	const { plan, rows } = await planUserDataAdoption(manifestFor(backupPath));

	expect(plan.items).toEqual([
		{ kind: "rating", sourceId: backupPath, status: "failed", code: ADOPTION_CODES.sourceInvalid, detail: "newer_schema" },
	]);
	expect(rows).toEqual([]);
});

test("notes a legacy backup without a manifest on every prepared row", async () => {
	const backupPath = await createAdoptionBackup(tempDir(), { filePath: TARGET_PATH });
	await seedTarget();
	rmSync(backupManifestPath(backupPath));

	const { rows } = await planUserDataAdoption(manifestFor(backupPath));

	expect(rows.length).toBe(6);
	expect(rows[0]?.note).toBe("legacy backup manifest");
});
