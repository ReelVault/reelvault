import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { MetadataProvider, PluginManifest, PluginRuntime, ReelVaultPlugin } from "@reelvault/sdk/plugin";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { providerService } from "@/plugins/capabilities/provider.service";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { peopleRepository } from "@/repositories/catalog/people.repository";
import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import {
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertMetadataCast,
	insertMovies,
	insertPeople,
	insertProviders,
	selectPeople,
} from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { peopleService } from "./people.service";

const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

describe("peopleService.refresh", () => {
	test("keeps the stored name when the provider returns an empty name, and takes the other fields", async () => {
		await insertPeople(client(), { id: "p1", stableKey: "person:ann", name: "Ann", biography: "Old bio" });
		stubs.push(
			stubMethod(peopleRepository, "findFirstProviderLink", () => Promise.resolve({ externalId: "42", name: "Ann" })),
			stubMethod(providerService, "fetchPerson", () =>
				Promise.resolve([{ metadata: { name: "", biography: "New bio", birthday: null, gender: null, popularity: 3.5 } }]),
			),
		);

		await peopleService.refresh("p1");

		const [person] = await selectPeople(client());
		expect(person).toMatchObject({ name: "Ann", biography: "New bio", popularity: 3.5 });
	});
});

const plugin: ReelVaultPlugin = { setup: async () => undefined };
const requestedLanguages: Array<string | undefined> = [];

/** A real provider on the registry: it records the language hint it receives and answers in that language. */
function registerBiographyProvider(): void {
	const provider: MetadataProvider = {
		id: "bio-provider",
		name: "Bio provider",
		version: "1.0.0",
		initialize: async () => undefined,
		search: async () => [],
		getDetails: async () => null,
		getSeasonDetails: async () => null,
		getEpisodeDetails: async () => null,
		getPersonDetails: (externalId, hints) => {
			requestedLanguages.push(hints?.language);

			return Promise.resolve({ externalId, name: "Ann", biography: hints?.language ? `${hints.language} biography` : "default biography" });
		},
	};
	const manifest: PluginManifest = {
		id: "bio-provider-plugin",
		name: "Bio provider plugin",
		version: "1.0.0",
		entry: "./dist/index.js",
		capabilities: ["metadataProvider"],
	};
	const runtime: PluginRuntime = {
		manifest,
		plugin,
		state: "discovered",
		providerIds: ["bio-provider"],
		subtitleProviderIds: [],
		analyzerIds: [],
		jobNames: [],
	};
	pluginRegistry.register(runtime, [provider]);
	pluginRegistry.enable(manifest.id);
}

/** Links person `p1` to the provider's external id 42. */
async function linkPersonToProvider(): Promise<void> {
	await insertPeople(client(), { id: "p1", stableKey: "person:ann", name: "Ann" });
	const [provider] = await insertProviders(client(), {
		stableKey: "bio-provider-person-42",
		name: "bio-provider",
		entityType: "person",
		externalId: "42",
	});
	if (!provider) throw new Error("Expected the provider insert to return a row");
	await client().insert(schema.personProviders).values({ personId: "p1", providerId: provider.id });
}

/** Credits person `p1` on one title per entry, each file in the given library. */
async function creditOnTitles(titles: Array<{ metadataId: string; libraryId: string }>): Promise<void> {
	for (const { metadataId, libraryId } of titles) {
		await insertMetadata(client(), {
			id: metadataId,
			stableKey: metadataId,
			title: metadataId,
			type: "movie",
			releaseDate: "2020-01-01",
		});
		const [movie] = await insertMovies(client(), { stableKey: metadataId, metadataId });
		await insertMediaFiles(client(), {
			libraryId,
			metadataId,
			movieId: movie?.id,
			filePath: `/${metadataId}.mkv`,
			fileName: `${metadataId}.mkv`,
		});
		await insertMetadataCast(client(), { metadataId, personId: "p1", role: "Actor", sortOrder: 0 });
	}
}

describe("peopleService.refresh biography language", () => {
	beforeEach(() => {
		registerBiographyProvider();
	});

	afterEach(() => {
		pluginRegistry.clear();
		requestedLanguages.length = 0;
		providerService.resetCaches();
	});

	test("asks the provider for the language of the library that holds most of the person's titles", async () => {
		const [polish] = await insertLibraries(client(), { name: "Polish", type: "movies", metadataLanguage: "pl" });
		const [english] = await insertLibraries(client(), { name: "English", type: "movies", metadataLanguage: "en" });
		if (!(polish && english)) throw new Error("Expected the library inserts to return rows");
		await linkPersonToProvider();
		await creditOnTitles([
			{ metadataId: "title-1", libraryId: polish.id },
			{ metadataId: "title-2", libraryId: polish.id },
			{ metadataId: "title-3", libraryId: english.id },
		]);

		await peopleService.refresh("p1");

		expect(requestedLanguages).toEqual(["pl"]);
		const [person] = await selectPeople(client());
		expect(person?.biography).toBe("pl biography");
	});

	test("uses the provider's default language when the library of the person's titles has no override", async () => {
		const [unlabelled] = await insertLibraries(client(), { name: "Unlabelled", type: "movies" });
		if (!unlabelled) throw new Error("Expected the library insert to return a row");
		await linkPersonToProvider();
		await creditOnTitles([{ metadataId: "title-1", libraryId: unlabelled.id }]);

		await peopleService.refresh("p1");

		expect(requestedLanguages).toEqual([undefined]);
		const [person] = await selectPeople(client());
		expect(person?.biography).toBe("default biography");
	});

	test("keeps one cached biography per language", async () => {
		await linkPersonToProvider();

		const polish = await providerService.fetchPerson("42", "pl");
		const byDefault = await providerService.fetchPerson("42");

		expect(polish[0]?.metadata.biography).toBe("pl biography");
		expect(byDefault[0]?.metadata.biography).toBe("default biography");
		expect(requestedLanguages).toEqual(["pl", undefined]);
	});
});
