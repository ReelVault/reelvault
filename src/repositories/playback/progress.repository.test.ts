import { expect, test } from "bun:test";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { seedTitle } from "../../../tests/helpers/media.fixture";
import { insertPlaybackProgress } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { findViewerProfilesByMetadataId } from "./progress.repository";

const db = useTestDatabase();

test("a profile with progress on two files of one title is a single viewer", async () => {
	const client = db.client();
	await seedTitle(client);
	await client
		.insert(schema.mediaFiles)
		.values({ id: "mf-2", libraryId: "lib-1", metadataId: "meta-1", movieId: "movie-1", fileName: "heat-2.mkv", filePath: "/heat-2.mkv" });
	await insertPlaybackProgress(client, [
		{ id: "pg-1", profileId: "profile-1", mediaFileId: "mf-1", position: 10, duration: 100, completed: false },
		{ id: "pg-2", profileId: "profile-1", mediaFileId: "mf-2", position: 20, duration: 100, completed: false },
	]);

	expect(await findViewerProfilesByMetadataId("meta-1")).toEqual([{ profileId: "profile-1", userId: "user-1" }]);
});
