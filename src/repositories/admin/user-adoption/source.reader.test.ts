import { expect, test } from "bun:test";
import { join } from "node:path";

import {
	BACKUP_FILE_PATH,
	BACKUP_HISTORY_ID,
	BACKUP_MEDIA_ID,
	BACKUP_METADATA_ID,
	BACKUP_MTIME,
	BACKUP_SIZE,
	BACKUP_SOURCE_PROFILE,
	BACKUP_SOURCE_USER,
	BACKUP_STABLE_KEY,
	BACKUP_WATCHED_AT,
	createAdoptionBackup,
} from "@/services/admin/users/user-data-adoption/user-data-adoption.planner.fixture";

import { useTempDir } from "../../../../tests/helpers/temp-dir.helper";
import { readAdoptionSourceCatalog, readAdoptionSourcePage } from "./source.reader";

const tempDir = useTempDir("rv-adoption-reader-");

test("derives explicit owner evidence and catalog identities from a migrated backup", async () => {
	const path = await createAdoptionBackup(tempDir());
	const catalog = readAdoptionSourceCatalog(path, [{ sourceUserId: BACKUP_SOURCE_USER, sourceProfileIds: [BACKUP_SOURCE_PROFILE] }]);

	expect(catalog?.owners).toEqual([
		{
			sourceUserId: BACKUP_SOURCE_USER,
			hasUser: true,
			hasAccount: true,
			profiles: [{ id: BACKUP_SOURCE_PROFILE, userId: BACKUP_SOURCE_USER }],
		},
	]);
	expect(catalog?.metadata.get(BACKUP_METADATA_ID)).toBe(BACKUP_STABLE_KEY);
	expect(catalog?.mediaFiles.get(BACKUP_MEDIA_ID)).toEqual({
		id: BACKUP_MEDIA_ID,
		filePath: BACKUP_FILE_PATH,
		size: BACKUP_SIZE,
		sourceMtimeMs: BACKUP_MTIME,
		metadataId: BACKUP_METADATA_ID,
	});
	expect(catalog?.migrationTags.some((tag) => tag.endsWith("_1.4.0_release"))).toBe(true);
});

test("keyset pages watched history one bounded page at a time", async () => {
	const path = await createAdoptionBackup(tempDir());
	const first = readAdoptionSourcePage(path, [BACKUP_SOURCE_PROFILE], "history", null, 1);

	expect(first?.rows).toEqual([
		{
			kind: "history",
			sourceId: BACKUP_HISTORY_ID,
			sourceProfileId: BACKUP_SOURCE_PROFILE,
			mediaFileId: BACKUP_MEDIA_ID,
			durationWatched: 120,
			isFullWatch: true,
			isManual: true,
			watchedAt: BACKUP_WATCHED_AT,
		},
	]);
	expect(first?.nextCursor).toBe(BACKUP_HISTORY_ID);

	const second = readAdoptionSourcePage(path, [BACKUP_SOURCE_PROFILE], "history", first?.nextCursor ?? null, 1);
	expect(second?.rows).toEqual([]);
	expect(second?.nextCursor).toBe(null);
});

test("reads only the profiles named in the explicit owner mapping", async () => {
	const path = await createAdoptionBackup(tempDir());
	const page = readAdoptionSourcePage(path, ["not-mapped"], "rating", null, 10);

	expect(page?.rows).toEqual([]);
});

test("reports no source for a backup file that cannot be opened", () => {
	const missing = join(tempDir(), "absent.sqlite");
	expect(readAdoptionSourceCatalog(missing, [])).toBe(null);
	expect(readAdoptionSourcePage(missing, [BACKUP_SOURCE_PROFILE], "rating", null, 10)).toBe(null);
});
