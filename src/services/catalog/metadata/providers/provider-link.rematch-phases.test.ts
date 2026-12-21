import { afterEach, describe, expect, test } from "bun:test";

import { imageProcessingService } from "@/modules/images/image-processing.service";
import { providerService } from "@/plugins/capabilities/provider.service";
import { seasonsRepository } from "@/repositories/catalog/seasons.repository";
import { delay } from "@/utils/async/cancellation.utils";
import { DomainError } from "@/utils/errors/domain.errors";

import { stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { insertEpisodes, insertMetadata, insertSeasons, selectMetadata, selectSeasons } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { rematch } from "./provider-link.service";

// A rematch runs against the test database for its title and season rows; the
// provider fetch and the artwork pipeline are stubbed at the process
// boundary, recording each artwork replacement so the outcome can be
// asserted as the literal set of replaced paths.
const db = useTestDatabase();
const stubs: Array<{ restore(): void }> = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

const ARTWORK_FAILURE = new DomainError("internal", "artwork replacement failed", { code: "metadata.refresh_images_failed" });
const SEASON_SYNC_FAILURE = new DomainError("internal", "season sync failed", { code: "metadata.refresh_failed" });

interface WorldConfig {
	providerOverrides?: Record<string, unknown>;
	artwork?: (seasonStarted: Promise<void>) => Promise<void>;
	seasonFails?: boolean;
}

function providerResultWith(overrides: Record<string, unknown>): Record<string, unknown> {
	return {
		externalId: "show-ext-1",
		title: "Provider Show",
		releaseDate: "2021-02-02",
		posterPath: "https://img/poster.jpg",
		backdropPath: "https://img/backdrop.jpg",
		logoPath: "https://img/logo.jpg",
		seasons: [
			{
				externalId: "season-ext-1",
				seasonNumber: 1,
				name: "Season One",
				overview: "new overview",
				posterPath: "https://img/s1.jpg",
				episodes: [],
			},
		],
		popularity: 5,
		...overrides,
	};
}

interface RematchWorld {
	artworkCalls: string[];
	events: string[];
	seasonReads: number;
	seasonStarted: Promise<void>;
}

function stubWorld(config: WorldConfig = {}): RematchWorld {
	const world: RematchWorld = { artworkCalls: [], events: [], seasonReads: 0, seasonStarted: Promise.resolve() };
	let markSeasonStarted: () => void = () => undefined;
	world.seasonStarted = new Promise<void>((resolve) => {
		markSeasonStarted = resolve;
	});
	const originalFindSeasons = seasonsRepository.findByMetadataId.bind(seasonsRepository);

	stubs.push(
		stubMethod(providerService, "fetchDetailsByProvider", () => providerResultWith(config.providerOverrides ?? {})),
		stubMethod(
			imageProcessingService,
			"replaceProviderArtwork",
			async (_metadataId: string, artwork: { posterPath?: string; backdropPath?: string; logoPath?: string }) => {
				world.events.push("artwork:start");
				world.artworkCalls.push(`poster=${artwork.posterPath} backdrop=${artwork.backdropPath} logo=${artwork.logoPath}`);
				if (config.artwork) {
					await config.artwork(world.seasonStarted);
				}
				world.events.push("artwork:done");
				world.artworkCalls.push("done");
			},
		),
		stubMethod(seasonsRepository, "findByMetadataId", async (metadataId: string) => {
			world.seasonReads++;
			world.events.push("season:start");
			markSeasonStarted();
			if (config.seasonFails) throw SEASON_SYNC_FAILURE;

			return await originalFindSeasons(metadataId);
		}),
	);

	return world;
}

async function seedShow(metadataId: string): Promise<void> {
	await insertMetadata(db.client(), {
		id: metadataId,
		stableKey: metadataId,
		title: "Stored Show",
		type: "tv_show",
		releaseDate: "2020-01-01",
	});
	const [season] = await insertSeasons(db.client(), {
		stableKey: `${metadataId}-season-1`,
		metadataId,
		seasonNumber: 1,
		name: "Old Season",
		overview: "old overview",
	});
	await insertEpisodes(db.client(), {
		stableKey: `${metadataId}-episode-1`,
		seasonId: season?.id ?? "",
		episodeNumber: 1,
		title: "Old Episode",
	});
}

async function storedTitle(metadataId: string): Promise<string | undefined> {
	const row = (await selectMetadata(db.client())).find((item) => item.id === metadataId);

	return row?.title;
}

async function storedSeason(metadataId: string): Promise<string | undefined> {
	const row = (await selectSeasons(db.client())).find((item) => item.metadataId === metadataId);

	return `${row?.name}|${row?.overview}`;
}

describe("rematch artwork and season phases", () => {
	test("replaces the artwork and syncs the season when both phases succeed", async () => {
		await seedShow("rematch-phases-both");
		const world = stubWorld();

		await rematch("rematch-phases-both", { providerId: "tmdb", externalId: "show-ext-1" });

		expect(await storedTitle("rematch-phases-both")).toBe("Provider Show");
		expect(await storedSeason("rematch-phases-both")).toBe("Season One|new overview");
		expect(world.artworkCalls).toEqual([
			"poster=https://img/poster.jpg backdrop=https://img/backdrop.jpg logo=https://img/logo.jpg",
			"done",
		]);
	});

	test("starts the season sync while the artwork replacement is still running", async () => {
		await seedShow("rematch-phases-overlap");
		const world = stubWorld({
			artwork: async (seasonStarted) => {
				// The artwork phase waits until the season phase has started; a
				// sequential rematch would only get here through the delay
				// fallback, with the season starting afterwards.
				await Promise.race([seasonStarted, delay(2_000)]);
			},
		});

		await rematch("rematch-phases-overlap", { providerId: "tmdb", externalId: "show-ext-1" });

		expect(world.events.indexOf("season:start")).toBeLessThan(world.events.indexOf("artwork:done"));
		expect(await storedSeason("rematch-phases-overlap")).toBe("Season One|new overview");
	});

	test("syncs the season when the artwork replacement fails", async () => {
		await seedShow("rematch-phases-artwork-fails");
		const world = stubWorld({
			artwork: () => {
				throw ARTWORK_FAILURE;
			},
		});

		await expect(rematch("rematch-phases-artwork-fails", { providerId: "tmdb", externalId: "show-ext-1" })).rejects.toBe(ARTWORK_FAILURE);
		expect(await storedTitle("rematch-phases-artwork-fails")).toBe("Provider Show");
		expect(await storedSeason("rematch-phases-artwork-fails")).toBe("Season One|new overview");
		expect(world.artworkCalls).toEqual(["poster=https://img/poster.jpg backdrop=https://img/backdrop.jpg logo=https://img/logo.jpg"]);
	});

	test("keeps the replaced artwork when the season sync fails", async () => {
		await seedShow("rematch-phases-season-fails");
		const world = stubWorld({ seasonFails: true });

		await expect(rematch("rematch-phases-season-fails", { providerId: "tmdb", externalId: "show-ext-1" })).rejects.toBe(
			SEASON_SYNC_FAILURE,
		);
		expect(await storedTitle("rematch-phases-season-fails")).toBe("Provider Show");
		expect(await storedSeason("rematch-phases-season-fails")).toBe("Old Season|old overview");
		expect(world.artworkCalls).toEqual([
			"poster=https://img/poster.jpg backdrop=https://img/backdrop.jpg logo=https://img/logo.jpg",
			"done",
		]);
	});

	test("reports both failures when artwork replacement and season sync fail together", async () => {
		await seedShow("rematch-phases-both-fail");
		stubWorld({
			seasonFails: true,
			artwork: () => {
				throw ARTWORK_FAILURE;
			},
		});

		let caught: unknown;
		try {
			await rematch("rematch-phases-both-fail", { providerId: "tmdb", externalId: "show-ext-1" });
		} catch (error) {
			caught = error;
		}

		expect(caught).toMatchObject({ category: "internal", code: "internal" });
		if (!(caught instanceof DomainError)) throw new Error("expected the wrapped failure to be a DomainError");
		expect(caught.cause).toBeInstanceOf(AggregateError);
		if (!(caught.cause instanceof AggregateError)) throw new Error("expected the wrapped cause to be an AggregateError");
		expect(caught.cause.errors).toHaveLength(2);
		expect(caught.cause.errors[0]).toBe(ARTWORK_FAILURE);
		expect(caught.cause.errors[1]).toBe(SEASON_SYNC_FAILURE);
		expect(await storedSeason("rematch-phases-both-fail")).toBe("Old Season|old overview");
	});

	test("syncs the season when the provider offers no artwork", async () => {
		await seedShow("rematch-phases-no-artwork");
		const world = stubWorld({
			providerOverrides: { posterPath: undefined, backdropPath: undefined, logoPath: undefined },
		});

		await rematch("rematch-phases-no-artwork", { providerId: "tmdb", externalId: "show-ext-1" });

		expect(await storedSeason("rematch-phases-no-artwork")).toBe("Season One|new overview");
		expect(world.artworkCalls).toEqual(["poster=undefined backdrop=undefined logo=undefined", "done"]);
	});

	test("does not read the stored seasons when the provider offers none", async () => {
		await seedShow("rematch-phases-no-seasons");
		const world = stubWorld({ providerOverrides: { seasons: undefined } });

		await rematch("rematch-phases-no-seasons", { providerId: "tmdb", externalId: "show-ext-1" });

		expect(world.seasonReads).toBe(0);
		expect(await storedSeason("rematch-phases-no-seasons")).toBe("Old Season|old overview");
		expect(world.artworkCalls).toEqual([
			"poster=https://img/poster.jpg backdrop=https://img/backdrop.jpg logo=https://img/logo.jpg",
			"done",
		]);
	});
});
