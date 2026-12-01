// awaits: sequential-file — snapshots are built after the ratings are written to the real catalog rows
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DiscoverSection } from "@reelvault/sdk/common";
import { eq } from "drizzle-orm";
import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { insertProfiles, insertUsers } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { discoverService } from "./discover.service";
import { discoverSnapshotStore } from "./discover-snapshot.store";
import { buildDiscoverFullView } from "./discover-view.builder";

const db = useTestDatabase();
let cacheDir = "";

beforeEach(async () => {
	cacheDir = mkdtempSync(join(tmpdir(), "rv-discover-kids-"));
	discoverSnapshotStore.setDirectory(() => cacheDir);
	discoverService.clearCache();
	discoverService.setRefreshEnqueuer(async () => undefined);

	const client = db.client();
	await insertUsers(client, [
		{ id: "user-1", name: "Kid", email: "kid@example.com", emailVerified: true },
		{ id: "user-2", name: "Adult", email: "adult@example.com", emailVerified: true },
	]);
	await insertProfiles(client, [
		{ id: "profile-kids", userId: "user-1", name: "Kids", kids: true },
		{ id: "profile-adult", userId: "user-2", name: "Adult", kids: false },
	]);
	await insertMovieMediaFile(client, "/movies/g.mkv", "movie-g");
	await insertMovieMediaFile(client, "/movies/r.mkv", "movie-r");
	await client.update(schema.metadata).set({ contentRating: "G" }).where(eq(schema.metadata.id, "movie-g"));
	await client.update(schema.metadata).set({ contentRating: "R" }).where(eq(schema.metadata.id, "movie-r"));

	const view = await buildDiscoverFullView("profile-kids");
	await discoverSnapshotStore.put("profile-kids", view);
	await discoverSnapshotStore.put("profile-adult", view);
});

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
	discoverSnapshotStore.setDirectory(() => serverConfig.paths.cache);
	discoverService.setRefreshEnqueuer(undefined);
	rmSync(cacheDir, { recursive: true, force: true });
});

test("a kids profile sees only titles allowed by the server rating ceiling", async () => {
	systemSettingsStore.setRuntimeValue("profiles.kids.maxContentRating", "PG");
	const sections: DiscoverSection[] = ["recentlyAddedMovies"];

	const kids = await discoverService.getDiscoverViewWithMeta({ limit: 10, sections }, "profile-kids");
	const adult = await discoverService.getDiscoverViewWithMeta({ limit: 10, sections }, "profile-adult");

	expect(kids.view.recentlyAddedMovies?.map((item) => item.id)).toEqual(["movie-g"]);
	expect([...(adult.view.recentlyAddedMovies?.map((item) => item.id) ?? [])].toSorted()).toEqual(["movie-g", "movie-r"]);
});
