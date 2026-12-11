import { beforeEach, describe, expect, test } from "bun:test";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { selectProfilePreferenceOverrides } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { ProfilePreferencesRepository, type SmartPlayPreferences } from "./profile-preferences.repository";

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

	test("two concurrent policy writes keep both entries", async () => {
		await seedProfile("p-race");
		const repository = createRepository();

		await Promise.all([
			repository.setSeriesSpecialsPolicy({ profileId: "p-race", metadataId: "meta-1", policy: "hidden" }),
			repository.setSeriesSpecialsPolicy({ profileId: "p-race", metadataId: "meta-2", policy: "seasonZero" }),
		]);

		expect(await repository.getSeriesSpecialsPolicies({ profileId: "p-race" })).toEqual({
			"meta-1": "hidden",
			"meta-2": "seasonZero",
		});
	});

	test("two concurrent subtitle-delay writes keep both entries", async () => {
		await seedProfile("p-delay-race");
		const repository = createRepository();

		await Promise.all([
			repository.setSubtitleDelay({ profileId: "p-delay-race", scope: "file", id: "file-1", delayMs: 500 }),
			repository.setSubtitleDelay({ profileId: "p-delay-race", scope: "file", id: "file-2", delayMs: -250 }),
		]);

		expect((await repository.getSubtitleDelays({ profileId: "p-delay-race" })).files).toEqual({
			"file-1": 500,
			"file-2": -250,
		});
	});
});

describe("profilePreferencesRepository: next up rules", () => {
	const defaults = { rejectedSeriesIds: [], maxAgeDays: null, rewatchSeriesIds: [] };
	const rules = { rejectedSeriesIds: ["meta-1"], maxAgeDays: 7, rewatchSeriesIds: ["meta-2"] };

	test("defaults to no rules and prunes the JSON override when all rules are cleared", async () => {
		await seedProfile("p-rules");
		const repository = createRepository();

		expect(await repository.getNextUpRules({ profileId: "p-rules" })).toEqual(defaults);

		await repository.setNextUpRules({ profileId: "p-rules", rules });

		expect(await repository.getNextUpRules({ profileId: "p-rules" })).toEqual(rules);
		expect(await selectProfilePreferenceOverrides(databaseFactory.getClient())).toEqual([
			expect.objectContaining({
				profileId: "p-rules",
				key: "nextUpRules",
				value: '{"rejectedSeriesIds":["meta-1"],"maxAgeDays":7,"rewatchSeriesIds":["meta-2"]}',
			}),
		]);

		await repository.setNextUpRules({ profileId: "p-rules", rules: defaults });
		expect(await repository.listByProfileId({ profileId: "p-rules" })).toEqual({});
	});

	test("keeps each profile's rules separate", async () => {
		await seedProfile("p-one-rules");
		await seedProfile("p-two-rules");
		const repository = createRepository();
		await repository.setNextUpRules({ profileId: "p-one-rules", rules });
		await repository.setNextUpRules({
			profileId: "p-two-rules",
			rules: { rejectedSeriesIds: ["meta-3"], maxAgeDays: 30, rewatchSeriesIds: [] },
		});

		expect(await repository.getNextUpRules({ profileId: "p-one-rules" })).toEqual(rules);
		expect(await repository.getNextUpRules({ profileId: "p-two-rules" })).toEqual({
			rejectedSeriesIds: ["meta-3"],
			maxAgeDays: 30,
			rewatchSeriesIds: [],
		});
	});

	test("ignores malformed stored rules field by field", async () => {
		await seedProfile("p-bad-rules");
		await databaseFactory.getClient().insert(schema.profilePreferenceOverrides).values({
			profileId: "p-bad-rules",
			key: "nextUpRules",
			value: '{"rejectedSeriesIds":["meta-1",42],"maxAgeDays":-5,"rewatchSeriesIds":"nope"}',
		});

		expect(await createRepository().getNextUpRules({ profileId: "p-bad-rules" })).toEqual({
			rejectedSeriesIds: ["meta-1"],
			maxAgeDays: null,
			rewatchSeriesIds: [],
		});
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

describe("profilePreferencesRepository: concurrent smart-play reads", () => {
	const profileId = "p-concurrent";
	const expected: SmartPlayPreferences = {
		policies: { "meta-1": "seasonZero" },
		rules: { rejectedSeriesIds: ["meta-3"], maxAgeDays: 7, rewatchSeriesIds: [] },
		episodeOrders: {
			"meta-4": { mode: "absolute", episodeIds: [] },
			"meta-5": { mode: "manual", episodeIds: ["ep-2"] },
		},
	};

	beforeEach(async () => {
		await seedProfile(profileId);
		await databaseFactory
			.getClient()
			.insert(schema.profilePreferenceOverrides)
			.values([
				{ profileId, key: "seriesSpecialsPolicies", value: '{"meta-1":"seasonZero","meta-2":"unknown"}' },
				{ profileId, key: "nextUpRules", value: '{"rejectedSeriesIds":["meta-3"],"maxAgeDays":7,"rewatchSeriesIds":[]}' },
				{
					profileId,
					key: "seriesEpisodeOrders",
					value: '{"meta-4":{"mode":"absolute","episodeIds":["ep-1"]},"meta-5":{"mode":"manual","episodeIds":["ep-2"]}}',
				},
			]);
	});

	/** Counts client acquisitions, which is one SELECT per repository read (no write occurs here). */
	async function withCountedReads<T>(work: () => Promise<T>): Promise<{ result: T; calls: number }> {
		const original = databaseFactory.getClient.bind(databaseFactory);
		let calls = 0;
		const stub = stubMethod(databaseFactory, "getClient", (options: Parameters<typeof databaseFactory.getClient>[0]) => {
			calls++;

			return original(options);
		});
		try {
			return { result: await work(), calls };
		} finally {
			stub.restore();
		}
	}

	test("coalesces three concurrent preference getters into one cold-cache read", async () => {
		const repository = createRepository();
		const { result, calls } = await withCountedReads(async () =>
			Promise.all([
				repository.getSeriesSpecialsPolicies({ profileId }),
				repository.getNextUpRules({ profileId }),
				repository.getSeriesEpisodeOrders({ profileId }),
			]),
		);

		expect(calls).toBe(1);
		expect(result).toEqual([expected.policies, expected.rules, expected.episodeOrders]);
	});

	test("parses all three smart-play preference sets from one cached read", async () => {
		const repository = createRepository();
		await repository.getSmartPlayPreferences({ profileId });

		const { result, calls } = await withCountedReads(async () => await repository.getSmartPlayPreferences({ profileId }));

		expect(calls).toBe(0);
		expect(result).toEqual(expected);
	});

	test("reads the stored policy again after a profile write invalidates the cache", async () => {
		const repository = createRepository();
		await repository.getSmartPlayPreferences({ profileId });
		await repository.setSeriesSpecialsPolicy({ profileId, metadataId: "meta-1", policy: "hidden" });

		const { result, calls } = await withCountedReads(async () => await repository.getSmartPlayPreferences({ profileId }));

		expect(calls).toBe(1);
		expect(result).toEqual({ ...expected, policies: { "meta-1": "hidden" } });
	});
});
