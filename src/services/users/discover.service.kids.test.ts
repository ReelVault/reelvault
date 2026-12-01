// awaits: sequential-file — snapshots are built after the ratings are written to the real catalog rows
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DiscoverSection } from "@reelvault/sdk/common";
import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { seedRatedTitles } from "../../../tests/helpers/kids-policy.fixture";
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

	await seedRatedTitles(db.client());

	const view = await buildDiscoverFullView("profile-kids");
	await discoverSnapshotStore.put("profile-kids", view);
	await discoverSnapshotStore.put("profile-adult", view);
	await discoverSnapshotStore.put("profile-capped", view);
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

test("an explicit ceiling on a non-kids profile filters before the section limit and fields projection", async () => {
	const sections: DiscoverSection[] = ["recentlyAddedMovies"];

	const capped = await discoverService.getDiscoverViewWithMeta({ limit: 10, sections, fields: "id,title,contentRating" }, "profile-capped");
	const adult = await discoverService.getDiscoverViewWithMeta({ limit: 10, sections, fields: "id,title,contentRating" }, "profile-adult");

	expect(capped.view.recentlyAddedMovies?.map((item) => item.id)).toEqual(["movie-g"]);
	expect(adult.view.recentlyAddedMovies?.map((item) => item.id).toSorted()).toEqual(["movie-g", "movie-r"]);
});
