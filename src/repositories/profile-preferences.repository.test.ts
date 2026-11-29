import { beforeEach, describe, expect, test } from "bun:test";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { ProfilePreferencesRepository } from "@/repositories/profile-preferences.repository";
import { selectProfilePreferenceOverrides } from "../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../tests/helpers/test-database.helper";

useTestDatabase();

beforeEach(async () => {
	await databaseFactory
		.getClient()
		.insert(schema.users)
		.values({ id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
});

async function seedProfile(profileId: string): Promise<void> {
	await databaseFactory.getClient().insert(schema.profiles).values({ id: profileId, userId: "user-1", name: profileId });
}

function createRepository(): ProfilePreferencesRepository {
	return new ProfilePreferencesRepository(databaseFactory);
}

describe("profilePreferencesRepository", () => {
	test("applyUpdate stores only values that differ from the defaults", async () => {
		await seedProfile("p-sparse");
		const repository = createRepository();
		const preferences = await repository.applyUpdate({
			profileId: "p-sparse",
			body: { autoplay: true, subtitleSize: "large" },
		});

		expect(preferences.autoplay).toBe(true);
		expect(preferences.subtitleSize).toBe("large");
		expect(await repository.listByProfileId({ profileId: "p-sparse" })).toEqual({ autoplay: "true", subtitleSize: "large" });
	});

	test("applyUpdate prunes overrides that fall back to the defaults again", async () => {
		await seedProfile("p-prune");
		const repository = createRepository();
		await repository.applyUpdate({ profileId: "p-prune", body: { autoplay: true, subtitlesEnabled: false } });
		await repository.applyUpdate({ profileId: "p-prune", body: { autoplay: false } });

		expect(await repository.listByProfileId({ profileId: "p-prune" })).toEqual({ subtitlesEnabled: "false" });

		const preferences = await repository.getEffective({ profileId: "p-prune" });
		expect(preferences.autoplay).toBe(false);
	});

	test("applyUpdate clears languages to null without storing an override", async () => {
		await seedProfile("p-lang");
		const repository = createRepository();
		await repository.applyUpdate({ profileId: "p-lang", body: { audioLanguage: "pl" } });

		const withLanguage = await repository.getEffective({ profileId: "p-lang" });
		expect(withLanguage.audioLanguage).toBe("pl");

		const cleared = await repository.applyUpdate({ profileId: "p-lang", body: { audioLanguage: "" } });
		expect(cleared.audioLanguage).toBeNull();
		expect(await repository.listByProfileId({ profileId: "p-lang" })).toEqual({});
	});

	test("reset removes every stored override", async () => {
		await seedProfile("p-reset");
		const repository = createRepository();
		await repository.applyUpdate({ profileId: "p-reset", body: { autoplay: true, subtitleColor: "cyan" } });

		const preferences = await repository.reset({ profileId: "p-reset" });

		expect(preferences.autoplay).toBe(false);
		expect(preferences.subtitleColor).toBe("white");
		expect(await repository.listByProfileId({ profileId: "p-reset" })).toEqual({});
	});

	test("getEffective falls back to the default for corrupt stored values", async () => {
		await seedProfile("p-corrupt");
		const repository = createRepository();
		await databaseFactory
			.getClient()
			.insert(schema.profilePreferenceOverrides)
			.values({ profileId: "p-corrupt", key: "subtitleSize", value: "gigantic" });

		const preferences = await repository.getEffective({ profileId: "p-corrupt" });

		expect(preferences.subtitleSize).toBe("normal");
	});

	test("applyUpdate ignores keys outside the preference registry", async () => {
		await seedProfile("p-rogue");
		const repository = createRepository();
		const body = { autoplay: true, rogueKey: "x" };

		const preferences = await repository.applyUpdate({ profileId: "p-rogue", body });

		expect(preferences.autoplay).toBe(true);
		expect(await repository.listByProfileId({ profileId: "p-rogue" })).toEqual({ autoplay: "true" });
	});
});

describe("profilePreferencesRepository: series specials policies", () => {
	test("defaults to separate and stores only explicit policies as JSON", async () => {
		await seedProfile("p-specials");
		const repository = createRepository();

		expect(await repository.getSeriesSpecialsPolicies({ profileId: "p-specials" })).toEqual({});

		await repository.setSeriesSpecialsPolicy({ profileId: "p-specials", metadataId: "meta-1", policy: "seasonZero" });

		expect(await repository.getSeriesSpecialsPolicies({ profileId: "p-specials" })).toEqual({ "meta-1": "seasonZero" });
		expect(await selectProfilePreferenceOverrides(databaseFactory.getClient())).toEqual([
			expect.objectContaining({ profileId: "p-specials", key: "seriesSpecialsPolicies", value: '{"meta-1":"seasonZero"}' }),
		]);

		await repository.setSeriesSpecialsPolicy({ profileId: "p-specials", metadataId: "meta-1", policy: "hidden" });
		expect(await repository.getSeriesSpecialsPolicies({ profileId: "p-specials" })).toEqual({ "meta-1": "hidden" });

		await repository.setSeriesSpecialsPolicy({ profileId: "p-specials", metadataId: "meta-1", policy: "separate" });
		expect(await repository.listByProfileId({ profileId: "p-specials" })).toEqual({});
	});

	test("keeps each profile's policies separate", async () => {
		await seedProfile("p-a");
		await seedProfile("p-b");
		const repository = createRepository();
		await repository.setSeriesSpecialsPolicy({ profileId: "p-a", metadataId: "meta-1", policy: "hidden" });
		await repository.setSeriesSpecialsPolicy({ profileId: "p-b", metadataId: "meta-1", policy: "seasonZero" });

		expect(await repository.getSeriesSpecialsPolicies({ profileId: "p-a" })).toEqual({ "meta-1": "hidden" });
		expect(await repository.getSeriesSpecialsPolicies({ profileId: "p-b" })).toEqual({ "meta-1": "seasonZero" });
	});

	test("ignores unknown stored policies", async () => {
		await seedProfile("p-invalid");
		await databaseFactory
			.getClient()
			.insert(schema.profilePreferenceOverrides)
			.values({ profileId: "p-invalid", key: "seriesSpecialsPolicies", value: '{"meta-1":"unknown"}' });

		expect(await createRepository().getSeriesSpecialsPolicies({ profileId: "p-invalid" })).toEqual({});
	});
});

describe("profilePreferencesRepository: continue watching pins", () => {
	test("stores pinned title ids as JSON without changing the preference contract", async () => {
		await seedProfile("p-pins");
		const repository = createRepository();

		await repository.setContinueWatchingPin({ profileId: "p-pins", metadataId: "meta-1", pinned: true });

		expect(await repository.getContinueWatchingPins({ profileId: "p-pins" })).toEqual(["meta-1"]);
		expect(await selectProfilePreferenceOverrides(databaseFactory.getClient())).toEqual([
			expect.objectContaining({ profileId: "p-pins", key: "continueWatchingPins", value: '["meta-1"]' }),
		]);
		expect(await repository.getEffective({ profileId: "p-pins" })).not.toHaveProperty("continueWatchingPins");
	});

	test("unpin removes one id and prunes the key when the last pin goes", async () => {
		await seedProfile("p-unpin");
		const repository = createRepository();
		await repository.setContinueWatchingPin({ profileId: "p-unpin", metadataId: "meta-1", pinned: true });
		await repository.setContinueWatchingPin({ profileId: "p-unpin", metadataId: "meta-2", pinned: true });

		await repository.setContinueWatchingPin({ profileId: "p-unpin", metadataId: "meta-1", pinned: false });

		expect(await repository.getContinueWatchingPins({ profileId: "p-unpin" })).toEqual(["meta-2"]);
		expect(await selectProfilePreferenceOverrides(databaseFactory.getClient())).toEqual([
			expect.objectContaining({ profileId: "p-unpin", key: "continueWatchingPins", value: '["meta-2"]' }),
		]);

		await repository.setContinueWatchingPin({ profileId: "p-unpin", metadataId: "meta-2", pinned: false });

		expect(await repository.getContinueWatchingPins({ profileId: "p-unpin" })).toEqual([]);
		expect(await repository.listByProfileId({ profileId: "p-unpin" })).toEqual({});
	});

	test("keeps each profile's pins separate", async () => {
		await seedProfile("p-one");
		await seedProfile("p-two");
		const repository = createRepository();
		await repository.setContinueWatchingPin({ profileId: "p-one", metadataId: "meta-a", pinned: true });
		await repository.setContinueWatchingPin({ profileId: "p-two", metadataId: "meta-b", pinned: true });

		await repository.setContinueWatchingPin({ profileId: "p-one", metadataId: "meta-a", pinned: false });

		expect(await repository.getContinueWatchingPins({ profileId: "p-one" })).toEqual([]);
		expect(await repository.getContinueWatchingPins({ profileId: "p-two" })).toEqual(["meta-b"]);
	});
});
