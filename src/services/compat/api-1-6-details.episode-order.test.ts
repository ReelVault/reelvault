import { beforeEach, describe, expect, test } from "bun:test";

import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";

import { insertEpisodes, insertMetadata, insertProfiles, insertSeasons, insertUsers } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { readLegacyDetailsView } from "./api-1-6-details.reader";

const db = useTestDatabase();

beforeEach(async () => {
	const client = db.client();
	await insertUsers(client, { id: "user-1", name: "Ann", email: "ann@example.test", emailVerified: true });
	await insertProfiles(client, { id: "profile-1", userId: "user-1", name: "Ann" });
	await insertMetadata(client, {
		id: "meta-series",
		stableKey: "series:1",
		title: "Series",
		type: "tv_show",
		releaseDate: "2026-01-01",
	});
	await insertSeasons(client, { id: "season-1", metadataId: "meta-series", stableKey: "season:1", seasonNumber: 1 });
	await insertEpisodes(client, [
		{ id: "ep-1", seasonId: "season-1", stableKey: "episode:1", episodeNumber: 1, absoluteNumber: 2 },
		{ id: "ep-2", seasonId: "season-1", stableKey: "episode:2", episodeNumber: 2, absoluteNumber: 1 },
	]);
});

describe("metadata details episode list order", () => {
	test("uses season and episode order without a stored preference", async () => {
		const view = await readLegacyDetailsView("meta-series", "profile-1");

		expect(view.seasons[0]?.episodes.map((episode) => episode.id)).toEqual(["ep-1", "ep-2"]);
	});

	test("uses absolute order when the profile chose it", async () => {
		await profilePreferencesRepository.setSeriesEpisodeOrder({
			profileId: "profile-1",
			metadataId: "meta-series",
			ordering: { mode: "absolute", episodeIds: [] },
		});

		const view = await readLegacyDetailsView("meta-series", "profile-1");

		expect(view.seasons[0]?.episodes.map((episode) => episode.id)).toEqual(["ep-2", "ep-1"]);
	});

	test("uses the profile's manual order inside a season", async () => {
		await profilePreferencesRepository.setSeriesEpisodeOrder({
			profileId: "profile-1",
			metadataId: "meta-series",
			ordering: { mode: "manual", episodeIds: ["ep-2", "ep-1"] },
		});

		const view = await readLegacyDetailsView("meta-series", "profile-1");

		expect(view.seasons[0]?.episodes.map((episode) => episode.id)).toEqual(["ep-2", "ep-1"]);
	});
});
