import { beforeEach, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { insertProfiles, insertSessions, insertUsers } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";

const database = useTestDatabase();

beforeEach(async () => {
	await insertUsers(database.client(), { id: "user-1", name: "Ada", email: "ada@example.test", emailVerified: true });
	await insertProfiles(database.client(), { id: "profile-1", userId: "user-1", name: "Main" });
});

test("a download reads its pin through both relation directions", async () => {
	const client = database.client();
	const mediaFileId = await insertMovieMediaFile(client, "/media/pinned.mkv", "meta-1");
	await client.insert(schema.downloads).values({ id: "download-1", profileId: "profile-1", mediaFileId });
	await client.insert(schema.downloadPins).values({ downloadId: "download-1" });

	const download = await database.db().query.downloads.findFirst({ where: { id: "download-1" }, with: { pin: true } });
	expect(download?.pin?.downloadId).toBe("download-1");

	const pin = await database.db().query.downloadPins.findFirst({ where: { downloadId: "download-1" }, with: { download: true } });
	if (!pin?.download) expect.unreachable();
	expect(pin.download.id).toBe("download-1");
});

test("a profile session lock reads its session and profile through both relation directions", async () => {
	const client = database.client();
	await insertSessions(client, {
		id: "session-1",
		userId: "user-1",
		token: "token-1",
		expiresAt: new Date("2027-01-01T00:00:00.000Z"),
	});
	await client.insert(schema.profileSessionLocks).values({ sessionId: "session-1", profileId: "profile-1" });

	const lock = await database
		.db()
		.query.profileSessionLocks.findFirst({ where: { sessionId: "session-1" }, with: { session: true, profile: true } });
	expect(lock?.session?.id).toBe("session-1");
	expect(lock?.profile?.id).toBe("profile-1");

	const session = await database.db().query.sessions.findFirst({ where: { id: "session-1" }, with: { profileLock: true } });
	expect(session?.profileLock?.profileId).toBe("profile-1");

	const profile = await database.db().query.profiles.findFirst({ where: { id: "profile-1" }, with: { sessionLocks: true } });
	expect(profile?.sessionLocks.map((row) => row.sessionId)).toEqual(["session-1"]);
});
