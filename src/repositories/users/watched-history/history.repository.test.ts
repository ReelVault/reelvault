import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { insertProfiles, insertUsers, insertWatchedHistory, selectWatchedHistory } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { pruneOlderThan } from "./history.repository";

const db = useTestDatabase();
const CUTOFF = new Date("2026-01-06T00:00:00.000Z");

test("prunes only plays before the cutoff in bounded batches", async () => {
	const client = db.client();
	await insertUsers(client, { id: "user-1", name: "Ada", email: "ada@example.test", emailVerified: true });
	await insertProfiles(client, { id: "profile-1", userId: "user-1", name: "Main" });
	const mediaFileId = await insertMovieMediaFile(client, "/media/history.mkv", "meta-1");
	for (const day of [1, 2, 3, 4, 5]) {
		await insertWatchedHistory(client, {
			id: `old-${day}`,
			profileId: "profile-1",
			mediaFileId,
			watchedAt: new Date(`2026-01-0${day}T00:00:00.000Z`),
			isFullWatch: true,
			isManual: false,
		});
	}
	await insertWatchedHistory(client, {
		id: "recent",
		profileId: "profile-1",
		mediaFileId,
		watchedAt: new Date("2026-01-10T00:00:00.000Z"),
		isFullWatch: true,
		isManual: false,
	});

	// The DELETE count is the invariant: five old rows at two per statement
	// need three bounded statements, not one unbounded write.
	const originalQuery = Database.prototype.query;
	let deleteStatements = 0;
	const querySpy = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
		if (sql.includes('delete from "watched_history"')) deleteStatements++;

		return originalQuery.call(this, sql);
	} as typeof originalQuery);
	let deleted = 0;
	try {
		deleted = await pruneOlderThan(CUTOFF, 2);
	} finally {
		querySpy.mockRestore();
	}

	expect(deleted).toBe(5);
	expect(deleteStatements).toBe(3);
	expect((await selectWatchedHistory(client)).map((row) => row.id)).toEqual(["recent"]);
});
