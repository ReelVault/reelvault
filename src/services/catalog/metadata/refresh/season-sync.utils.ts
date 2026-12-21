import type { ProviderEpisodeResult, ProviderSeasonResult } from "@reelvault/sdk/plugin";

import { episodesRepository } from "@/repositories/catalog/episodes.repository";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { seasonsRepository } from "@/repositories/catalog/seasons.repository";
import type { ImageOwnerRef } from "@/repositories/images/images.types";
import { firstWinsByNumber } from "@/services/catalog/catalog.utils";
import { groupBy } from "@/utils/array/array.utils";
import { errorMessage } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

const logger = createLogger("SeasonSync");

/** The owner row travels with the task so the image step does not re-read what the sync just loaded. */
export type SeasonImageTask =
	| { kind: "season"; metadataId: string; seasonId: string; seasonNumber: string; urls: string; owner: ImageOwnerRef }
	| {
			kind: "episode";
			metadataId: string;
			episodeId: string;
			seasonNumber: string;
			episodeNumber: string;
			urls: string;
			owner: ImageOwnerRef;
	  };

type SeasonRow = Awaited<ReturnType<typeof seasonsRepository.findByMetadataId>>[number];
type EpisodeRow = Awaited<ReturnType<typeof episodesRepository.findBySeasonIds>>[number];
type SeasonUpdate = Parameters<typeof seasonsRepository.updateManyFields>[0][number];
type EpisodeUpdate = Parameters<typeof episodesRepository.updateManyFields>[0][number];

function collectSeasonImageTasks(
	metadataId: string,
	existingSeasons: SeasonRow[],
	seasonsByNumber: Map<number, ProviderSeasonResult>,
): SeasonImageTask[] {
	const tasks: SeasonImageTask[] = [];
	for (const existingSeason of existingSeasons) {
		const seasonInfo = seasonsByNumber.get(existingSeason.seasonNumber);
		if (!seasonInfo) continue;

		if (seasonInfo.posterPath) {
			tasks.push({
				kind: "season",
				metadataId,
				seasonId: existingSeason.id,
				seasonNumber: String(existingSeason.seasonNumber),
				urls: seasonInfo.posterPath,
				owner: { stableKey: existingSeason.stableKey, imageId: existingSeason.imageId },
			});
		}
	}

	return tasks;
}

async function fetchMissingEpisodeMap(
	seasonsNeedingFetch: SeasonRow[],
	fetchMissingEpisodes: ((seasonNumber: number) => Promise<ProviderEpisodeResult[] | undefined>) | undefined,
): Promise<Map<number, ProviderEpisodeResult[]>> {
	const fetchedEpisodes = new Map<number, ProviderEpisodeResult[]>();
	if (!fetchMissingEpisodes || seasonsNeedingFetch.length === 0) return fetchedEpisodes;

	// The mapper swallows provider failures per season, so `all` cannot reject.
	const results = await Promise.all(
		seasonsNeedingFetch.map(async (s) => {
			try {
				const eps = await fetchMissingEpisodes(s.seasonNumber);

				return { seasonNumber: s.seasonNumber, eps };
			} catch (error) {
				// Provider outage / rate limit for one season must not look like a
				// fully successful sync — the catalog silently stays stale.
				logger.warn("Provider episode fetch failed — season left as-is", { seasonNumber: s.seasonNumber, error: errorMessage(error) });

				return { seasonNumber: s.seasonNumber, eps: undefined };
			}
		}),
	);
	for (const result of results) {
		if (result.eps) fetchedEpisodes.set(result.seasonNumber, result.eps);
	}

	return fetchedEpisodes;
}

/**
 * Drizzle skips `undefined` fields in .set(), so only provided values count as
 * changes. Returns whether any of `keys` differs from the stored row.
 */
function changedFields<T extends object>(
	existing: T,
	provided: { [K in keyof T]?: T[K] | undefined },
	keys: ReadonlyArray<keyof T>,
): boolean {
	return keys.some((key) => provided[key] !== undefined && existing[key] !== provided[key]);
}

/** Returns true when the provider episode reported fallback-language content. */
function processExistingEpisode(
	metadataId: string,
	existingSeason: SeasonRow,
	existingEpisode: EpisodeRow,
	episodeInfo: ProviderEpisodeResult,
	output: { episodeUpdates: EpisodeUpdate[]; tasks: SeasonImageTask[] },
): boolean {
	const { episodeUpdates, tasks } = output;
	// Drizzle skips `undefined` fields in .set(), so only compare provided values.
	const absoluteNumber = episodeInfo.absoluteNumber === undefined ? undefined : Number(episodeInfo.absoluteNumber);
	const changed =
		existingEpisode.title !== episodeInfo.name ||
		changedFields(existingEpisode, { overview: episodeInfo.overview, airDate: episodeInfo.airDate, absoluteNumber }, [
			"overview",
			"airDate",
			"absoluteNumber",
		]);

	if (changed) {
		episodeUpdates.push({
			id: existingEpisode.id,
			values: {
				title: episodeInfo.name,
				overview: episodeInfo.overview,
				airDate: episodeInfo.airDate,
				...(absoluteNumber === undefined ? {} : { absoluteNumber }),
			},
		});
	}

	if (episodeInfo.thumbnailPath) {
		tasks.push({
			kind: "episode",
			metadataId,
			episodeId: existingEpisode.id,
			seasonNumber: String(existingSeason.seasonNumber),
			episodeNumber: String(existingEpisode.episodeNumber),
			urls: episodeInfo.thumbnailPath,
			owner: { stableKey: existingEpisode.stableKey, imageId: existingEpisode.imageId },
		});
	}

	return episodeInfo.hasMissingTranslation === true;
}

function processExistingEpisodes(
	params: {
		metadataId: string;
		existingSeasons: SeasonRow[];
		seasonsByNumber: Map<number, ProviderSeasonResult>;
		episodesBySeason: Map<string, EpisodeRow[]>;
		fetchedEpisodes: Map<number, ProviderEpisodeResult[]>;
	},
	episodeUpdates: EpisodeUpdate[],
	tasks: SeasonImageTask[],
): boolean {
	const { metadataId, existingSeasons, seasonsByNumber, episodesBySeason, fetchedEpisodes } = params;
	let episodeMissingTranslation = false;
	for (const existingSeason of existingSeasons) {
		const seasonInfo = seasonsByNumber.get(existingSeason.seasonNumber);
		if (!seasonInfo) continue;

		const existingEpisodes = episodesBySeason.get(existingSeason.id) ?? [];
		if (existingEpisodes.length === 0) continue;

		const episodes =
			seasonInfo.episodes && seasonInfo.episodes.length > 0 ? seasonInfo.episodes : fetchedEpisodes.get(existingSeason.seasonNumber);

		if (!episodes) continue;

		const episodesByNumber = firstWinsByNumber(episodes, (episode) => episode.episodeNumber);

		for (const existingEpisode of existingEpisodes) {
			const episodeInfo = episodesByNumber.get(existingEpisode.episodeNumber);
			if (!episodeInfo) continue;

			if (processExistingEpisode(metadataId, existingSeason, existingEpisode, episodeInfo, { episodeUpdates, tasks })) {
				episodeMissingTranslation = true;
			}
		}
	}

	return episodeMissingTranslation;
}

export async function syncSeasonsAndEpisodes(
	metadataId: string,
	seasons: ProviderSeasonResult[] | undefined,
	fetchMissingEpisodes?: (seasonNumber: number) => Promise<ProviderEpisodeResult[] | undefined>,
): Promise<SeasonImageTask[]> {
	const tasks: SeasonImageTask[] = [];
	if (!seasons || seasons.length === 0) return tasks;

	const existingSeasons = await seasonsRepository.findByMetadataId(metadataId);
	if (existingSeasons.length === 0) return tasks;

	const seasonsByNumber = firstWinsByNumber(seasons, (season) => season.seasonNumber);

	// One chunked CASE update for all changed seasons.
	// Drizzle skips `undefined` fields in .set(), so only compare provided values.
	const seasonUpdates: SeasonUpdate[] = [];
	for (const existingSeason of existingSeasons) {
		const seasonInfo = seasonsByNumber.get(existingSeason.seasonNumber);
		if (!seasonInfo) continue;

		const values = { name: seasonInfo.name, overview: seasonInfo.overview, airDate: seasonInfo.airDate, status: seasonInfo.status };
		if (!changedFields(existingSeason, values, ["name", "overview", "airDate", "status"])) continue;

		seasonUpdates.push({ id: existingSeason.id, values });
	}

	if (seasonUpdates.length > 0) await seasonsRepository.updateManyFields(seasonUpdates);

	// Propagate child fallback-language content to the series-level flag.
	let missingTranslation = existingSeasons.some((season) => seasonsByNumber.get(season.seasonNumber)?.hasMissingTranslation === true);

	tasks.push(...collectSeasonImageTasks(metadataId, existingSeasons, seasonsByNumber));

	// Only payload seasons feed the episode diff below (absent seasons are
	// skipped there), so episodes of other stored seasons are never loaded.
	const payloadSeasonIds = existingSeasons.filter((season) => seasonsByNumber.has(season.seasonNumber)).map((season) => season.id);
	const payloadEpisodes = await episodesRepository.findBySeasonIds(payloadSeasonIds);

	const episodesBySeason = groupBy(payloadEpisodes, (ep) => ep.seasonId);

	const seasonsNeedingFetch = existingSeasons.filter((s) => {
		const seasonInfo = seasonsByNumber.get(s.seasonNumber);

		return seasonInfo && (!seasonInfo.episodes || seasonInfo.episodes.length === 0) && fetchMissingEpisodes;
	});
	const fetchedEpisodes = await fetchMissingEpisodeMap(seasonsNeedingFetch, fetchMissingEpisodes);

	const episodeUpdates: EpisodeUpdate[] = [];
	const episodeTasks: SeasonImageTask[] = [];
	const episodeMissingTranslation = processExistingEpisodes(
		{ metadataId, existingSeasons, seasonsByNumber, episodesBySeason, fetchedEpisodes },
		episodeUpdates,
		episodeTasks,
	);
	missingTranslation ||= episodeMissingTranslation;

	if (episodeUpdates.length > 0) await episodesRepository.updateManyFields(episodeUpdates);
	tasks.push(...episodeTasks);

	if (missingTranslation) {
		await metadataRepository.flagMissingTranslation(metadataId);
	}

	return tasks;
}
