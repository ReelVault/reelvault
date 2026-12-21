import { afterEach, describe, expect, test } from "bun:test";

import { imageProcessingService } from "@/modules/images/image-processing.service";
import { providerService } from "@/plugins/capabilities/provider.service";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { CancellationError, delay } from "@/utils/async/cancellation.utils";
import { DomainError } from "@/utils/errors/domain.errors";

import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertSeasons,
	selectEpisodes,
} from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { refreshImages } from "./images.service";

// refreshImages runs against the test database for its season/episode rows;
// the provider fetch and the image pipeline are stubbed at the process
// boundary, recording each artwork they replace so the outcome can be
// asserted as the literal set of replaced images.
const db = useTestDatabase();
const stubs: MethodStub[] = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

const TITLE_FAILURE = new DomainError("internal", "title artwork failed", { code: "metadata.refresh_images_failed" });
const SEASON_SYNC_FAILURE = new DomainError("internal", "season sync failed", { code: "metadata.refresh_failed" });

interface RefreshWorld {
	completed: string[];
	events: string[];
	seasonStarted: Promise<void>;
}

interface WorldConfig {
	type?: string;
	providerMetadata?: Record<string, unknown>;
	processMetadata?: (signal?: AbortSignal) => Promise<void>;
	resolveArtworkPolicy?: () => string;
}

function providerMetadataWith(overrides: Record<string, unknown>): Record<string, unknown> {
	return {
		posterPath: "https://img/poster.jpg",
		backdropPath: "https://img/backdrop.jpg",
		seasons: [
			{
				externalId: "season-ext-1",
				seasonNumber: 1,
				name: "Season 1",
				overview: "",
				posterPath: "https://img/s1.jpg",
				episodes: [
					{ externalId: "episode-ext-1", seasonNumber: 1, episodeNumber: 1, name: "Episode 1", thumbnailPath: "https://img/e1.jpg" },
				],
			},
		],
		...overrides,
	};
}

async function seedShow(): Promise<string> {
	const [metadata] = await insertMetadata(db.client(), {
		stableKey: "refresh-show",
		title: "Show",
		type: "tv_show",
		releaseDate: "2020-01-01",
	});
	const metadataId = metadata?.id ?? "";
	const [season] = await insertSeasons(db.client(), {
		stableKey: "refresh-season-1",
		metadataId,
		seasonNumber: 1,
		name: "Season 1",
		overview: "",
	});
	await insertEpisodes(db.client(), {
		stableKey: `refresh-episode-${season?.id ?? ""}-1`,
		seasonId: season?.id ?? "",
		episodeNumber: 1,
		title: "Episode 1",
	});

	return metadataId;
}

function stubWorld(config: WorldConfig = {}): RefreshWorld {
	const completed: string[] = [];
	const events: string[] = [];
	let markSeasonStarted: () => void = () => undefined;
	const seasonStarted = new Promise<void>((resolve) => {
		markSeasonStarted = resolve;
	});
	const type = config.type ?? "tv_show";

	stubs.push(
		stubMethod(metadataRepository, "findProviderDetails", () => ({
			type,
			primaryProviderId: "stub-provider",
			providers: [{ name: "stub-provider", entityType: type, externalId: "show-ext" }],
		})),
		stubMethod(providerService, "fetchDetailsByProvider", () => config.providerMetadata ?? providerMetadataWith({})),
		stubMethod(imageProcessingService, "resolveArtworkPolicyForMetadata", config.resolveArtworkPolicy ?? (() => "download")),
		stubMethod(
			imageProcessingService,
			"processMetadata",
			async (_metadataId: string, images: Array<{ type: string }>, _force: boolean, signal?: AbortSignal) => {
				events.push("metadata:start");
				if (config.processMetadata) {
					await config.processMetadata(signal);
				}
				events.push("metadata:done");
				completed.push(`metadata:${images.map((image) => image.type).join(",")}`);
			},
		),
		stubMethod(imageProcessingService, "processSeason", (input: { imagesUrl: string }) => {
			events.push("season:start");
			markSeasonStarted();
			completed.push(`season:${input.imagesUrl}`);
		}),
		stubMethod(imageProcessingService, "processEpisode", (input: { imagesUrl: string }) => {
			events.push("episode:start");
			completed.push(`episode:${input.imagesUrl}`);
		}),
	);

	return { completed, events, seasonStarted };
}

describe("refreshImages artwork phases", () => {
	test("refreshes title, season and episode artwork in one call when every phase succeeds", async () => {
		const metadataId = await seedShow();
		const world = stubWorld();

		await expect(refreshImages(metadataId, { force: true })).resolves.toEqual({ success: true });
		expect(world.completed.toSorted()).toEqual(["episode:https://img/e1.jpg", "metadata:poster,backdrop", "season:https://img/s1.jpg"]);
	});

	test("resolves the language once and fetches the title and its episodes in Polish", async () => {
		const metadataId = await seedShow();
		const [library] = await insertLibraries(db.client(), { name: "Polish refresh", type: "tv_shows", metadataLanguage: "pl" });
		const [episode] = await selectEpisodes(db.client());
		if (!(library && episode)) throw new Error("Expected the seeded library and episode");
		await insertMediaFiles(db.client(), {
			libraryId: library.id,
			metadataId,
			episodeId: episode.id,
			filePath: "/tv/refresh/e1.mkv",
			fileName: "e1.mkv",
		});

		const languages: Array<string | undefined> = [];
		const completed: string[] = [];
		let probeCount = 0;
		const originalProbe = mediaRepository.findPathsAndLibrariesByMetadataId.bind(mediaRepository);
		stubs.push(
			stubMethod(metadataRepository, "findProviderDetails", () => ({
				type: "tv_show",
				primaryProviderId: "stub-provider",
				providers: [{ name: "stub-provider", entityType: "tv_show", externalId: "show-ext" }],
			})),
			stubMethod(mediaRepository, "findPathsAndLibrariesByMetadataId", (id: string) => {
				probeCount++;

				return originalProbe(id);
			}),
			stubMethod(
				providerService,
				"fetchDetailsByProvider",
				(_providerId: string, _type: string, _externalId: string, options?: { language?: string }) => {
					languages.push(options?.language);

					return Promise.resolve({
						posterPath: "https://img/poster.jpg",
						seasons: [{ seasonNumber: 1, name: "Season 1", overview: "", posterPath: "https://img/s1.jpg", episodes: [] }],
					});
				},
			),
			stubMethod(providerService, "fetchSeasonFromLinks", (_links: unknown, seasonNumber: number, language?: string) => {
				languages.push(language);

				return Promise.resolve([
					{
						provider: "stub-provider",
						metadata: { seasonNumber, episodes: [{ episodeNumber: 1, name: "Episode 1", thumbnailPath: "https://img/e1.jpg" }] },
					},
				]);
			}),
			stubMethod(imageProcessingService, "resolveArtworkPolicyForMetadata", () => "download"),
			stubMethod(imageProcessingService, "processMetadata", () => {
				completed.push("metadata:poster");
			}),
			stubMethod(imageProcessingService, "processSeason", (input: { imagesUrl: string }) => {
				completed.push(`season:${input.imagesUrl}`);
			}),
			stubMethod(imageProcessingService, "processEpisode", (input: { imagesUrl: string }) => {
				completed.push(`episode:${input.imagesUrl}`);
			}),
		);

		await expect(refreshImages(metadataId, { force: true })).resolves.toEqual({ success: true });

		expect(probeCount).toBe(1);
		expect(languages).toEqual(["pl", "pl"]);
		expect(completed.toSorted()).toEqual(["episode:https://img/e1.jpg", "metadata:poster", "season:https://img/s1.jpg"]);
	});

	test("starts the season sync while the title artwork is still processing", async () => {
		const metadataId = await seedShow();
		const world = stubWorld({
			processMetadata: async () => {
				// The title phase waits until the season phase has started; a
				// sequential refresh would only get here through the delay
				// fallback, with the season starting afterwards.
				await Promise.race([world.seasonStarted, delay(2_000)]);
			},
		});

		await expect(refreshImages(metadataId, { force: true })).resolves.toEqual({ success: true });
		expect(world.events[0]).toBe("metadata:start");
		expect(world.events.indexOf("season:start")).toBeLessThan(world.events.indexOf("metadata:done"));
		expect(world.completed.toSorted()).toEqual(["episode:https://img/e1.jpg", "metadata:poster,backdrop", "season:https://img/s1.jpg"]);
	});
});

describe("refreshImages artwork phase failures", () => {
	test("still refreshes season and episode artwork when the title artwork fails", async () => {
		const metadataId = await seedShow();
		const world = stubWorld({
			processMetadata: () => {
				throw TITLE_FAILURE;
			},
		});

		await expect(refreshImages(metadataId, { force: true })).rejects.toBe(TITLE_FAILURE);
		expect(world.completed.toSorted()).toEqual(["episode:https://img/e1.jpg", "season:https://img/s1.jpg"]);
	});

	test("keeps the title artwork when the season sync fails", async () => {
		const metadataId = await seedShow();
		const world = stubWorld({
			resolveArtworkPolicy: () => {
				throw SEASON_SYNC_FAILURE;
			},
		});

		await expect(refreshImages(metadataId, { force: true })).rejects.toBe(SEASON_SYNC_FAILURE);
		expect(world.completed).toEqual(["metadata:poster,backdrop"]);
	});

	test("reports both failures when title artwork and season sync fail together", async () => {
		const metadataId = await seedShow();
		const world = stubWorld({
			processMetadata: () => {
				throw TITLE_FAILURE;
			},
			resolveArtworkPolicy: () => {
				throw SEASON_SYNC_FAILURE;
			},
		});

		let caught: unknown;
		try {
			await refreshImages(metadataId, { force: true });
		} catch (error) {
			caught = error;
		}

		expect(caught).toMatchObject({ category: "internal", code: "internal" });
		if (!(caught instanceof DomainError)) throw new Error("expected the wrapped failure to be a DomainError");
		expect(caught.cause).toBeInstanceOf(AggregateError);
		if (!(caught.cause instanceof AggregateError)) throw new Error("expected the wrapped cause to be an AggregateError");
		expect(caught.cause.errors).toHaveLength(2);
		expect(caught.cause.errors[0]).toBe(TITLE_FAILURE);
		expect(caught.cause.errors[1]).toBe(SEASON_SYNC_FAILURE);
		expect(world.completed).toEqual([]);
	});

	test("replaces no artwork when the signal is already aborted", async () => {
		const metadataId = await seedShow();
		const world = stubWorld();
		const controller = new AbortController();
		controller.abort();

		await expect(refreshImages(metadataId, { force: true }, controller.signal)).rejects.toBeInstanceOf(CancellationError);
		expect(world.completed).toEqual([]);
	});

	test("replaces no artwork when the refresh is aborted before the phases start", async () => {
		const metadataId = await seedShow();
		const world = stubWorld({
			processMetadata: async (signal) => {
				await delay(5_000, signal);
			},
		});
		const controller = new AbortController();
		const pending = refreshImages(metadataId, { force: true }, controller.signal);
		controller.abort();

		await expect(pending).rejects.toBeInstanceOf(CancellationError);
		expect(world.completed).toEqual([]);
	});
});

describe("refreshImages artwork phase selection", () => {
	test("refreshes only the title artwork for a movie", async () => {
		const [metadata] = await insertMetadata(db.client(), {
			stableKey: "refresh-movie",
			title: "Movie",
			type: "movie",
			releaseDate: "2020-01-01",
		});
		const world = stubWorld({
			type: "movie",
			providerMetadata: providerMetadataWith({ posterPath: "https://img/poster.jpg", backdropPath: undefined, seasons: undefined }),
		});

		await expect(refreshImages(metadata?.id ?? "", { force: true })).resolves.toEqual({ success: true });
		expect(world.completed).toEqual(["metadata:poster"]);
	});

	test("refreshes season and episode artwork when the title has no artwork of its own", async () => {
		const metadataId = await seedShow();
		const world = stubWorld({
			providerMetadata: providerMetadataWith({ posterPath: undefined, backdropPath: undefined, logoPath: undefined }),
		});

		await expect(refreshImages(metadataId, { force: true })).resolves.toEqual({ success: true });
		expect(world.completed.toSorted()).toEqual(["episode:https://img/e1.jpg", "season:https://img/s1.jpg"]);
	});

	test("succeeds without artwork when the provider offers no images at all", async () => {
		const metadataId = await seedShow();
		const world = stubWorld({
			providerMetadata: providerMetadataWith({ posterPath: undefined, backdropPath: undefined, logoPath: undefined, seasons: [] }),
		});

		await expect(refreshImages(metadataId, { force: true })).resolves.toEqual({ success: true });
		expect(world.completed).toEqual([]);
	});
});
