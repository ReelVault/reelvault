import { beforeEach, describe, expect, test } from "bun:test";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";

import { insertProfiles, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { NextUpRulesService } from "./next-up-rules.service";

useTestDatabase();

beforeEach(async () => {
	const client = databaseFactory.getClient();
	await insertUsers(client, { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client, { id: "p-1", userId: "user-1", name: "Ann" });
	await insertProfiles(client, { id: "p-2", userId: "user-1", name: "Bob" });
});

function createService(): NextUpRulesService {
	return new NextUpRulesService(profilePreferencesRepository);
}

describe("next up rules service", () => {
	test("returns unchanged defaults before any rule is stored", async () => {
		expect(await createService().getRules("p-1")).toEqual({ rejectedSeriesIds: [], maxAgeDays: null, rewatchSeriesIds: [] });
	});

	test("rejects and restores a series with stable action results", async () => {
		const service = createService();

		expect(await service.rejectSeries("meta-1", "p-1")).toEqual({ metadataId: "meta-1", rejected: true });
		expect(await service.getRules("p-1")).toEqual({
			rejectedSeriesIds: ["meta-1"],
			maxAgeDays: null,
			rewatchSeriesIds: [],
		});

		expect(await service.restoreSeries("meta-1", "p-1")).toEqual({ metadataId: "meta-1", rejected: false });
		expect(await service.getRules("p-1")).toEqual({ rejectedSeriesIds: [], maxAgeDays: null, rewatchSeriesIds: [] });
	});

	test("sets the days-back limit and the rewatch marker, then clears them", async () => {
		const service = createService();

		expect(await service.setMaxAgeDays(7, "p-1")).toEqual({ maxAgeDays: 7 });
		expect(await service.markRewatch("meta-1", "p-1")).toEqual({ metadataId: "meta-1", rewatch: true });
		expect(await service.getRules("p-1")).toEqual({
			rejectedSeriesIds: [],
			maxAgeDays: 7,
			rewatchSeriesIds: ["meta-1"],
		});

		expect(await service.clearRewatch("meta-1", "p-1")).toEqual({ metadataId: "meta-1", rewatch: false });
		expect(await service.setMaxAgeDays(null, "p-1")).toEqual({ maxAgeDays: null });
		expect(await service.getRules("p-1")).toEqual({ rejectedSeriesIds: [], maxAgeDays: null, rewatchSeriesIds: [] });
	});

	test("keeps two profiles' rules independent", async () => {
		const service = createService();
		await service.rejectSeries("meta-1", "p-1");
		await service.setMaxAgeDays(30, "p-2");

		expect(await service.getRules("p-1")).toEqual({
			rejectedSeriesIds: ["meta-1"],
			maxAgeDays: null,
			rewatchSeriesIds: [],
		});
		expect(await service.getRules("p-2")).toEqual({
			rejectedSeriesIds: [],
			maxAgeDays: 30,
			rewatchSeriesIds: [],
		});
	});
});
