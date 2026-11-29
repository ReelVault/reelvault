import { beforeEach, describe, expect, test } from "bun:test";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { profilePreferencesRepository } from "@/repositories/profile-preferences.repository";
import { insertEpisodes, insertMetadata, insertProfiles, insertSeasons, insertUsers } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { SeriesPreferencesService } from "./series-preferences.service";

useTestDatabase();

beforeEach(async () => {
	const client = databaseFactory.getClient();
	await insertUsers(client, { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client, { id: "p-1", userId: "user-1", name: "Ann" });
	await insertMetadata(client, {
		id: "meta-series",
		stableKey: "series:1",
		title: "Series",
		type: "tv_show",
		releaseDate: "2026-01-01",
	});
	await insertSeasons(client, { id: "season-0", metadataId: "meta-series", stableKey: "season:0", seasonNumber: 0 });
	await insertEpisodes(client, {
		id: "ep-special",
		seasonId: "season-0",
		stableKey: "episode:special",
		episodeType: "special",
		episodeNumber: 1,
	});
});

describe("series preferences service", () => {
	test("returns the default policy and the title's special count", async () => {
		const service = new SeriesPreferencesService(profilePreferencesRepository);

		expect(await service.getSpecialsSettings("meta-series", "p-1")).toEqual({
			metadataId: "meta-series",
			specialsPolicy: "separate",
			specialsCount: 1,
		});
	});

	test("returns the stored policy as a stable action result", async () => {
		const service = new SeriesPreferencesService(profilePreferencesRepository);

		expect(await service.setSpecialsPolicy("meta-series", "seasonZero", "p-1")).toEqual({
			metadataId: "meta-series",
			specialsPolicy: "seasonZero",
			specialsCount: 1,
		});
		expect(await service.getSpecialsSettings("meta-series", "p-1")).toMatchObject({ specialsPolicy: "seasonZero" });
	});
});
