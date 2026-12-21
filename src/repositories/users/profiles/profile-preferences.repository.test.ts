import { beforeEach, describe, expect, test } from "bun:test";

import type { EpisodeOrdering } from "@/config/playback-rules.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { selectProfilePreferenceOverrides } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { pruneContinueWatchingPins, transferContinueWatchingPins } from "./continue-watching-pins.writer";
import { ProfilePreferencesRepository, profilePreferencesRepository, type SmartPlayPreferences } from "./profile-preferences.repository";

const { resetStatements, statements } = useTestDatabase({ queryStats: true });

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

	test("pruning deleted titles removes them from every profile's pins and reports the changed profiles", async () => {
		await seedProfile("p-prune-one");
		await seedProfile("p-prune-two");
		await profilePreferencesRepository.setContinueWatchingPin({ profileId: "p-prune-one", metadataId: "meta-1", pinned: true });
		await profilePreferencesRepository.setContinueWatchingPin({ profileId: "p-prune-one", metadataId: "meta-2", pinned: true });
		await profilePreferencesRepository.setContinueWatchingPin({ profileId: "p-prune-two", metadataId: "meta-1", pinned: true });

		const affected = await pruneContinueWatchingPins({ metadataIds: ["meta-1"] });

		expect(affected.toSorted()).toEqual(["p-prune-one", "p-prune-two"]);
		expect(await profilePreferencesRepository.getContinueWatchingPins({ profileId: "p-prune-one" })).toEqual(["meta-2"]);
		expect(await profilePreferencesRepository.getContinueWatchingPins({ profileId: "p-prune-two" })).toEqual([]);
		expect(await pruneContinueWatchingPins({ metadataIds: ["meta-missing"] })).toEqual([]);
		expect(await profilePreferencesRepository.getContinueWatchingPins({ profileId: "p-prune-one" })).toEqual(["meta-2"]);
	});

	test("prunes ten pins of one profile with one read and one write", async () => {
		await seedProfile("p-batch");
		const deleted = Array.from({ length: 10 }, (_, index) => `meta-${index}`);
		for (const metadataId of deleted) {
			await profilePreferencesRepository.setContinueWatchingPin({ profileId: "p-batch", metadataId, pinned: true });
		}
		resetStatements();

		const affected = await databaseFactory.transaction(async (tx) => await pruneContinueWatchingPins({ metadataIds: deleted, tx }));

		expect(affected).toEqual(["p-batch"]);
		// One scan of the pin rows plus one write for the profile: the old per-pin path ran 21.
		expect(statements()).toBe(2);
		expect(await profilePreferencesRepository.listByProfileId({ profileId: "p-batch" })).toEqual({});
	});

	test("moves a pin with one read-modify-write for its profile", async () => {
		await seedProfile("p-move");
		await profilePreferencesRepository.setContinueWatchingPin({ profileId: "p-move", metadataId: "source", pinned: true });
		resetStatements();

		const affected = await databaseFactory.transaction(
			async (tx) => await transferContinueWatchingPins({ sourceId: "source", targetId: "target", moveProfileIds: ["p-move"], tx }),
		);

		expect(affected).toEqual(["p-move"]);
		// One pin scan, one read of the profile's overrides and one write: the old path ran 5.
		expect(statements()).toBe(3);
		expect(await profilePreferencesRepository.getContinueWatchingPins({ profileId: "p-move" })).toEqual(["target"]);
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

describe("profilePreferencesRepository: cached row derivations", () => {
	const emptyRules = { rejectedSeriesIds: [], maxAgeDays: null, rewatchSeriesIds: [] };

	test("returns empty stored preference sets twice for a profile without overrides", async () => {
		await seedProfile("p-derived-empty");
		const repository = createRepository();

		expect(await repository.getSeriesEpisodeOrders({ profileId: "p-derived-empty" })).toEqual({});
		expect(await repository.getSubtitleDelays({ profileId: "p-derived-empty" })).toEqual({ files: {}, series: {} });
		expect(await repository.getSmartPlayPreferences({ profileId: "p-derived-empty" })).toEqual({
			policies: {},
			rules: emptyRules,
			episodeOrders: {},
		});

		expect(await repository.getSeriesEpisodeOrders({ profileId: "p-derived-empty" })).toEqual({});
		expect(await repository.getNextUpRules({ profileId: "p-derived-empty" })).toEqual(emptyRules);
		expect(await repository.getContinueWatchingPins({ profileId: "p-derived-empty" })).toEqual([]);
	});

	test("normalizes one manual series identically on a second read", async () => {
		await seedProfile("p-derived-one");
		await databaseFactory.getClient().insert(schema.profilePreferenceOverrides).values({
			profileId: "p-derived-one",
			key: "seriesEpisodeOrders",
			value:
				'{"meta-1":{"mode":"manual","episodeIds":["ep-2","ep-1","ep-2","",42]},"meta-2":{"mode":"absolute","episodeIds":["ep-x"]},"meta-3":{"mode":"bogus","episodeIds":["ep-y"]}}',
		});
		const repository = createRepository();
		const expectedOrders: Record<string, EpisodeOrdering> = {
			"meta-1": { mode: "manual", episodeIds: ["ep-2", "ep-1"] },
			"meta-2": { mode: "absolute", episodeIds: [] },
			"meta-3": { mode: "airing", episodeIds: [] },
		};

		expect(await repository.getSeriesEpisodeOrders({ profileId: "p-derived-one" })).toEqual(expectedOrders);
		expect(await repository.getSeriesEpisodeOrders({ profileId: "p-derived-one" })).toEqual(expectedOrders);
	});

	test("keeps a hundred manual series intact on a second read", async () => {
		await seedProfile("p-derived-many");
		const stored: Record<string, unknown> = {};
		for (let series = 0; series < 100; series++) {
			const episodeIds: string[] = [];
			for (let episode = 0; episode < 300; episode++) episodeIds.push(`ep-${series}-${episode}`);
			stored[`meta-${series}`] = { mode: "manual", episodeIds };
		}
		await databaseFactory
			.getClient()
			.insert(schema.profilePreferenceOverrides)
			.values({
				profileId: "p-derived-many",
				key: "seriesEpisodeOrders",
				value: JSON.stringify(stored),
			});
		const repository = createRepository();

		const first = await repository.getSeriesEpisodeOrders({ profileId: "p-derived-many" });
		expect(Object.keys(first).length).toBe(100);
		expect(first["meta-0"]?.mode).toBe("manual");
		expect(first["meta-0"]?.episodeIds.length).toBe(300);
		expect(first["meta-0"]?.episodeIds[0]).toBe("ep-0-0");
		expect(first["meta-0"]?.episodeIds[299]).toBe("ep-0-299");
		expect(first["meta-99"]?.episodeIds[299]).toBe("ep-99-299");

		const second = await repository.getSeriesEpisodeOrders({ profileId: "p-derived-many" });
		expect(second["meta-0"]?.episodeIds.length).toBe(300);
		expect(second["meta-0"]?.episodeIds[0]).toBe("ep-0-0");
		expect(second["meta-99"]?.mode).toBe("manual");
		expect(second["meta-99"]?.episodeIds[299]).toBe("ep-99-299");
	});
});

describe("profilePreferencesRepository: invalid cached row derivations", () => {
	const emptyRules = { rejectedSeriesIds: [], maxAgeDays: null, rewatchSeriesIds: [] };

	test("falls back to empty derivations for stored values that are not JSON objects", async () => {
		await seedProfile("p-derived-invalid");
		await databaseFactory
			.getClient()
			.insert(schema.profilePreferenceOverrides)
			.values([
				{ profileId: "p-derived-invalid", key: "seriesEpisodeOrders", value: "not-json{{" },
				{ profileId: "p-derived-invalid", key: "seriesSpecialsPolicies", value: '["seasonZero"]' },
				{ profileId: "p-derived-invalid", key: "nextUpRules", value: "also-not-json" },
				{ profileId: "p-derived-invalid", key: "continueWatchingPins", value: "meta-1,meta-2" },
				{ profileId: "p-derived-invalid", key: "mediaFileSubtitleDelays", value: "nope" },
				{ profileId: "p-derived-invalid", key: "seriesSubtitleDelays", value: '{"meta-1":100}' },
			]);
		const repository = createRepository();

		expect(await repository.getSeriesEpisodeOrders({ profileId: "p-derived-invalid" })).toEqual({});
		expect(await repository.getSeriesSpecialsPolicies({ profileId: "p-derived-invalid" })).toEqual({});
		expect(await repository.getNextUpRules({ profileId: "p-derived-invalid" })).toEqual(emptyRules);
		expect(await repository.getContinueWatchingPins({ profileId: "p-derived-invalid" })).toEqual(["meta-1", "meta-2"]);
		expect(await repository.getSubtitleDelays({ profileId: "p-derived-invalid" })).toEqual({ files: {}, series: { "meta-1": 100 } });

		expect(await repository.getSeriesEpisodeOrders({ profileId: "p-derived-invalid" })).toEqual({});
		expect(await repository.getSmartPlayPreferences({ profileId: "p-derived-invalid" })).toEqual({
			policies: {},
			rules: emptyRules,
			episodeOrders: {},
		});
	});

	test("keeps only well-formed entries of a partly invalid stored map", async () => {
		await seedProfile("p-derived-partly-invalid");
		await databaseFactory
			.getClient()
			.insert(schema.profilePreferenceOverrides)
			.values([
				{
					profileId: "p-derived-partly-invalid",
					key: "seriesEpisodeOrders",
					value: '{"meta-1":"manual","meta-2":null,"meta-3":{"mode":"manual","episodeIds":["ep-1",42,"","ep-1"]},"meta-4":[1,2]}',
				},
				{ profileId: "p-derived-partly-invalid", key: "seriesSpecialsPolicies", value: '{"meta-1":42,"meta-2":"hidden"}' },
				{ profileId: "p-derived-partly-invalid", key: "nextUpRules", value: '{"maxAgeDays":7}' },
			]);
		const repository = createRepository();

		expect(await repository.getSeriesEpisodeOrders({ profileId: "p-derived-partly-invalid" })).toEqual({
			"meta-3": { mode: "manual", episodeIds: ["ep-1"] },
		});
		expect(await repository.getSeriesSpecialsPolicies({ profileId: "p-derived-partly-invalid" })).toEqual({ "meta-2": "hidden" });
		expect(await repository.getNextUpRules({ profileId: "p-derived-partly-invalid" })).toEqual({
			rejectedSeriesIds: [],
			maxAgeDays: 7,
			rewatchSeriesIds: [],
		});

		expect(await repository.getSeriesEpisodeOrders({ profileId: "p-derived-partly-invalid" })).toEqual({
			"meta-3": { mode: "manual", episodeIds: ["ep-1"] },
		});
	});
});

describe("profilePreferencesRepository: effective reads of cached rows", () => {
	test("layers scalar overrides over defaults identically on a second effective read", async () => {
		await seedProfile("p-derived-effective");
		await databaseFactory
			.getClient()
			.insert(schema.profilePreferenceOverrides)
			.values([
				{ profileId: "p-derived-effective", key: "autoplay", value: "true" },
				{ profileId: "p-derived-effective", key: "audioLanguage", value: "pl" },
				{ profileId: "p-derived-effective", key: "subtitleSize", value: "gigantic" },
				{ profileId: "p-derived-effective", key: "subtitleColor", value: "cyan" },
			]);
		const repository = createRepository();

		const first = await repository.getEffective({ profileId: "p-derived-effective" });
		expect(first.autoplay).toBe(true);
		expect(first.audioLanguage).toBe("pl");
		expect(first.subtitleSize).toBe("normal");
		expect(first.subtitleColor).toBe("cyan");
		expect(first.language).toBe("en");

		const second = await repository.getEffective({ profileId: "p-derived-effective" });
		expect(second.autoplay).toBe(true);
		expect(second.audioLanguage).toBe("pl");
		expect(second.subtitleSize).toBe("normal");
		expect(second.subtitleColor).toBe("cyan");
		expect(second.language).toBe("en");
	});

	test("reflects a changed admin default on the next effective read without a profile write", async () => {
		await seedProfile("p-derived-default-change");
		await databaseFactory.getClient().insert(schema.profilePreferenceOverrides).values({
			profileId: "p-derived-default-change",
			key: "autoplay",
			value: "true",
		});
		const repository = createRepository();

		expect((await repository.getEffective({ profileId: "p-derived-default-change" })).theme).toBe("system");

		systemSettingsStore.setRuntimeValue("profiles.defaultPreferences.theme", "dark");
		try {
			const changed = await repository.getEffective({ profileId: "p-derived-default-change" });
			expect(changed.theme).toBe("dark");
			expect(changed.autoplay).toBe(true);
		} finally {
			systemSettingsStore.deleteRuntimeValues(["profiles.defaultPreferences.theme"]);
		}
	});

	test("reads the replacement manual order after a write replaces the stored rows", async () => {
		await seedProfile("p-derived-replaced");
		await databaseFactory.getClient().insert(schema.profilePreferenceOverrides).values({
			profileId: "p-derived-replaced",
			key: "seriesEpisodeOrders",
			value: '{"meta-1":{"mode":"manual","episodeIds":["ep-1"]}}',
		});
		const repository = createRepository();

		expect(await repository.getSeriesEpisodeOrders({ profileId: "p-derived-replaced" })).toEqual({
			"meta-1": { mode: "manual", episodeIds: ["ep-1"] },
		});

		await repository.setSeriesEpisodeOrder({
			profileId: "p-derived-replaced",
			metadataId: "meta-1",
			ordering: { mode: "manual", episodeIds: ["ep-9"] },
		});

		expect(await repository.getSeriesEpisodeOrders({ profileId: "p-derived-replaced" })).toEqual({
			"meta-1": { mode: "manual", episodeIds: ["ep-9"] },
		});
		expect(await repository.getSeriesEpisodeOrders({ profileId: "p-derived-replaced" })).toEqual({
			"meta-1": { mode: "manual", episodeIds: ["ep-9"] },
		});
	});
});

describe("profilePreferencesRepository: muted notification types", () => {
	const mutedCases: Array<{ label: string; stored: string; expected: string[] }> = [
		{ label: "a single muted type", stored: "system", expected: ["system"] },
		{ label: "several muted types in stored order", stored: "system,new_episode", expected: ["system", "new_episode"] },
		{ label: "duplicated muted types once", stored: "system,system,new_episode,system", expected: ["system", "new_episode"] },
		{ label: "whitespace around muted types", stored: "  system ,  new_episode , system ,", expected: ["system", "new_episode"] },
		{ label: "an unknown muted type verbatim", stored: "totally_unknown_type,system", expected: ["totally_unknown_type", "system"] },
		{ label: "blank segments between muted types", stored: ",,system,,", expected: ["system"] },
		{ label: "a whitespace-only stored value as no muted types", stored: "   ", expected: [] },
		{ label: "an empty stored value as no muted types", stored: "", expected: [] },
	];

	test.each(mutedCases)("reads $label", async ({ stored, expected }) => {
		await seedProfile("p-muted");
		await databaseFactory.getClient().insert(schema.profilePreferenceOverrides).values({
			profileId: "p-muted",
			key: "mutedNotificationTypes",
			value: stored,
		});
		const repository = createRepository();

		expect(await repository.getMutedNotificationTypes({ profileId: "p-muted" })).toEqual(expected);
		expect(await repository.getMutedNotificationTypes({ profileId: "p-muted" })).toEqual(expected);
	});

	test("reads no muted types for a profile without an override", async () => {
		await seedProfile("p-muted-empty");
		const repository = createRepository();

		expect(await repository.getMutedNotificationTypes({ profileId: "p-muted-empty" })).toEqual([]);
		expect(await repository.getMutedNotificationTypes({ profileId: "p-muted-empty" })).toEqual([]);
	});

	test("reads the replacement muted types after the stored override is replaced", async () => {
		await seedProfile("p-muted-replaced");
		await databaseFactory.getClient().insert(schema.profilePreferenceOverrides).values({
			profileId: "p-muted-replaced",
			key: "mutedNotificationTypes",
			value: "system",
		});
		const repository = createRepository();

		expect(await repository.getMutedNotificationTypes({ profileId: "p-muted-replaced" })).toEqual(["system"]);

		await repository.applyUpdate({ profileId: "p-muted-replaced", body: { mutedNotificationTypes: "new_episode,library" } });

		expect(await repository.getMutedNotificationTypes({ profileId: "p-muted-replaced" })).toEqual(["new_episode", "library"]);
		expect(await repository.getMutedNotificationTypes({ profileId: "p-muted-replaced" })).toEqual(["new_episode", "library"]);

		await repository.applyUpdate({ profileId: "p-muted-replaced", body: { mutedNotificationTypes: "" } });

		expect(await repository.getMutedNotificationTypes({ profileId: "p-muted-replaced" })).toEqual([]);
	});
});
