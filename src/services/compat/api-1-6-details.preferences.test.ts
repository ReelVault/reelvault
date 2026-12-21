import { beforeEach, expect, test } from "bun:test";

import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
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
	await insertSeasons(client, [
		{ id: "season-1", metadataId: "meta-series", stableKey: "season:1", seasonNumber: 1 },
		{ id: "season-0", metadataId: "meta-series", stableKey: "season:0", seasonNumber: 0 },
	]);
	await insertEpisodes(client, [
		{ id: "ep-1", seasonId: "season-1", stableKey: "episode:1", episodeNumber: 1, absoluteNumber: 2 },
		{ id: "ep-2", seasonId: "season-1", stableKey: "episode:2", episodeNumber: 2, absoluteNumber: 1 },
		{ id: "ep-0", seasonId: "season-0", stableKey: "episode:0", episodeNumber: 0, episodeType: "special" },
	]);
});

test("applies all stored smart-play preferences from one read in the details view", async () => {
	const repository = profilePreferencesRepository;
	await repository.setSeriesEpisodeOrder({
		profileId: "profile-1",
		metadataId: "meta-series",
		ordering: { mode: "absolute", episodeIds: [] },
	});
	await repository.setSeriesSpecialsPolicy({ profileId: "profile-1", metadataId: "meta-series", policy: "hidden" });
	await repository.setNextUpRules({
		profileId: "profile-1",
		rules: { rejectedSeriesIds: ["meta-series"], maxAgeDays: 7, rewatchSeriesIds: [] },
	});

	const original = repository.getSmartPlayPreferences.bind(repository);
	let calls = 0;
	const stub = stubMethod(repository, "getSmartPlayPreferences", (input: Parameters<typeof repository.getSmartPlayPreferences>[0]) => {
		calls++;

		return original(input);
	});
	try {
		const view = await readLegacyDetailsView("meta-series", "profile-1");

		expect(calls).toBe(1);
		expect(view.metadata.title).toBe("Series");
		expect(view.seasons.flatMap((season) => season.episodes.map((episode) => episode.id))).toEqual(["ep-2", "ep-1"]);
		expect(view.specialsCount).toBe(1);
	} finally {
		stub.restore();
	}
});
