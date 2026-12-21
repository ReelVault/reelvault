import { dirname } from "node:path";

import { systemResourcesService } from "@/config/system-resources.service";
import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { episodesRepository } from "@/repositories/catalog/episodes.repository";
import { seasonsRepository } from "@/repositories/catalog/seasons.repository";
import { toMap, unique } from "@/utils/array/array.utils";
import { KeyedMutex } from "@/utils/async/concurrency.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { getFileNameWithoutExt } from "@/utils/filesystem/path.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isNotNullish } from "@/utils/types/type.utils";

import { sidecarArtworkExporter, type SidecarArtworkWriter } from "./saver/sidecar-artwork.exporter";
import { episodeSnapshot, seasonSnapshot } from "./sidecar-snapshot.builder";
import { prepareStorageRoots, resolveMetadataStorageMode, resolveSeriesDirectory, usesSidecars } from "./sidecar-storage.utils";
import type {
	SidecarEpisodeRecord,
	SidecarFlavor,
	SidecarMetadataWriter,
	SidecarSaveOptions,
	SidecarSaveSummary,
	SidecarSeasonRecord,
	SidecarStorageLibrary,
	SidecarStorageMediaFile,
	SidecarWriteResult,
} from "./sidecar.types";

interface MovieSaveTarget {
	readonly mediaFile: SidecarStorageMediaFile;
	readonly episode?: undefined;
	readonly season?: undefined;
}

interface EpisodeSaveTarget {
	readonly mediaFile: SidecarStorageMediaFile;
	readonly episode: SidecarEpisodeRecord;
	readonly season: SidecarSeasonRecord;
}

type SaveTarget = MovieSaveTarget | EpisodeSaveTarget;

interface SeriesRows {
	episodesById: Map<string, SidecarEpisodeRecord>;
	seasonsById: Map<string, SidecarSeasonRecord>;
}

const EPISODE_RECORD_FIELDS = parseFields({ fields: "id,seasonId,title,episodeNumber,airDate,overview,imageId" });
const SEASON_RECORD_FIELDS = parseFields({ fields: "id,seasonNumber,name,airDate,overview,status,imageId" });

/** State shared by every target of one `saveLibraryMedia` run: write dedupe keys and per-key serialization. */
interface SaveScope {
	readonly flavor: SidecarFlavor;
	readonly storageRoots: ReturnType<typeof prepareStorageRoots>;
	readonly writes: KeyedMutex;
	readonly savedSeries: Set<string>;
	readonly savedSeasons: Set<string>;
	readonly options: SidecarSaveOptions;
	readonly summary: SidecarSaveSummary;
}

function isEpisodeSaveTarget(target: SaveTarget): target is EpisodeSaveTarget {
	return target.episode !== undefined;
}

/**
 * Batch-resolve episodes and seasons for the whole batch: previously one
 * lookup per distinct id (a series sidecar sync paid one episode query per
 * episode). Chunked `findByIds` keeps the SQLite variable limit in check.
 */
async function loadSeriesRows(sidecarFiles: SidecarStorageMediaFile[]): Promise<SeriesRows> {
	const episodeIds = unique(sidecarFiles.map((mediaFile) => mediaFile.episodeId).filter((episodeId) => isNotNullish(episodeId)));
	let episodesById: Map<string, SidecarEpisodeRecord>;
	if (episodeIds.length > 0) {
		episodesById = toMap(
			await episodesRepository.findRecordsByIds({ ids: episodeIds, fields: EPISODE_RECORD_FIELDS }),
			(episode) => episode.id,
		);
	} else {
		episodesById = new Map<string, SidecarEpisodeRecord>();
	}
	const seasonIds = unique([...episodesById.values()].map((episode) => episode.seasonId));
	let seasonsById: Map<string, SidecarSeasonRecord>;
	if (seasonIds.length > 0) {
		seasonsById = toMap(await seasonsRepository.findByIds({ ids: seasonIds, fields: SEASON_RECORD_FIELDS }), (season) => season.id);
	} else {
		seasonsById = new Map<string, SidecarSeasonRecord>();
	}
	return { episodesById, seasonsById };
}

export class SidecarMetadataStorageService {
	readonly serviceName = "SidecarMetadataStorageService";
	readonly logger = createLogger("SidecarMetadataStorageService");

	private readonly writer: SidecarMetadataWriter;
	private readonly artwork: SidecarArtworkWriter;

	constructor(writer: SidecarMetadataWriter, artwork: SidecarArtworkWriter = sidecarArtworkExporter) {
		this.writer = writer;
		this.artwork = artwork;
	}

	async saveLibraryMedia(
		library: SidecarStorageLibrary,
		mediaFiles: SidecarStorageMediaFile[],
		options: SidecarSaveOptions = {},
	): Promise<SidecarSaveSummary> {
		const storageRoots = prepareStorageRoots(library);
		const sidecarFiles = mediaFiles.filter((mediaFile) =>
			usesSidecars(resolveMetadataStorageMode(library, mediaFile.filePath, storageRoots)),
		);
		const summary: SidecarSaveSummary = { written: 0, skipped: 0 };
		if (sidecarFiles.length === 0) return summary;

		const rows = await loadSeriesRows(sidecarFiles);
		const targets = await mapConcurrent(sidecarFiles, systemResourcesService.getIoConcurrency(), (mediaFile) =>
			Promise.resolve(this.resolveSaveTarget(mediaFile, rows)),
		);

		const scope: SaveScope = {
			flavor: library.sidecarFlavor ?? "reelvault",
			storageRoots,
			writes: new KeyedMutex(),
			savedSeries: new Set<string>(),
			savedSeasons: new Set<string>(),
			options,
			summary,
		};
		await mapConcurrent(
			targets.filter((item) => isNotNullish(item)),
			Math.max(1, Math.floor(systemResourcesService.getIoConcurrency() / 2)),
			(target) => (isEpisodeSaveTarget(target) ? this.saveEpisodeTarget(target, scope) : this.saveMovieTarget(target, scope)),
		);

		return summary;
	}

	private resolveSaveTarget(mediaFile: SidecarStorageMediaFile, rows: SeriesRows): SaveTarget | null {
		if (mediaFile.movieId) return { mediaFile };

		if (!mediaFile.episodeId) return null;

		// Concurrent catalog changes (library removal mid-scan) can delete the
		// episode/season rows under us — skip this file instead of failing the
		// whole sidecar batch.
		const episode = rows.episodesById.get(mediaFile.episodeId);
		if (!episode) {
			this.logger.warn("Episode row missing — skipping sidecar save for media file", {
				mediaFilePath: mediaFile.filePath,
				episodeId: mediaFile.episodeId,
			});

			return null;
		}

		const season = rows.seasonsById.get(episode.seasonId);
		if (!season) {
			this.logger.warn("Season row missing — skipping sidecar save for media file", {
				mediaFilePath: mediaFile.filePath,
				episodeId: mediaFile.episodeId,
				seasonId: episode.seasonId,
			});

			return null;
		}

		return { mediaFile, episode, season };
	}

	private async saveMovieTarget(target: MovieSaveTarget, scope: SaveScope): Promise<void> {
		const { mediaFile } = target;
		const movieDirectory = dirname(mediaFile.filePath);
		await this.writeAndExport(
			scope,
			`movie:${mediaFile.metadataId}:${movieDirectory}`,
			movieDirectory,
			async () =>
				await this.writer.saveMovie({
					metadataId: mediaFile.metadataId,
					movieDirectory,
					flavor: scope.flavor,
					policy: scope.options.policy,
				}),
			async () => await this.artwork.saveTitleArtwork({ metadataId: mediaFile.metadataId, directory: movieDirectory }),
		);
	}

	private async saveEpisodeTarget(target: EpisodeSaveTarget, scope: SaveScope): Promise<void> {
		const { mediaFile, episode, season } = target;
		const episodeDirectory = dirname(mediaFile.filePath);
		const seriesDirectory = resolveSeriesDirectory(scope.storageRoots, episodeDirectory);

		// awaits: sequential — a series and season are written before the episode that sits under them
		await this.saveSeriesOnce(mediaFile, seriesDirectory, scope);
		await this.saveSeasonOnce(season, episodeDirectory, scope);

		await this.writeAndExport(
			scope,
			`episode:${episode.id}:${episodeDirectory}`,
			episodeDirectory,
			async () =>
				await this.writer.saveEpisode({
					episodeId: episode.id,
					episodeDirectory,
					videoBaseName: getFileNameWithoutExt(mediaFile.filePath),
					snapshot: episodeSnapshot(episode),
					flavor: scope.flavor,
					policy: scope.options.policy,
				}),
			async () =>
				await this.artwork.saveEpisodeArtwork({
					imageId: episode.imageId,
					directory: episodeDirectory,
					videoBaseName: getFileNameWithoutExt(mediaFile.filePath),
				}),
		);
	}

	private async saveSeriesOnce(mediaFile: SidecarStorageMediaFile, seriesDirectory: string, scope: SaveScope): Promise<void> {
		const seriesKey = `${mediaFile.metadataId}:${seriesDirectory}`;
		if (scope.savedSeries.has(seriesKey)) return;

		scope.savedSeries.add(seriesKey);
		await this.writeAndExport(
			scope,
			`series:${seriesKey}`,
			seriesDirectory,
			async () =>
				await this.writer.saveSeries({
					metadataId: mediaFile.metadataId,
					seriesDirectory,
					flavor: scope.flavor,
					policy: scope.options.policy,
				}),
			async () => await this.artwork.saveTitleArtwork({ metadataId: mediaFile.metadataId, directory: seriesDirectory }),
		);
	}

	/** One title document and its artwork under the same per-target write lock. */
	private async writeAndExport(
		scope: SaveScope,
		key: string,
		directory: string,
		write: () => Promise<SidecarWriteResult>,
		exportArtwork: () => Promise<unknown>,
	): Promise<void> {
		await scope.writes.runExclusive(key, async () => {
			if (scope.options.ensureDirectories === true && !(await createDirectory(directory))) {
				throw new DomainError("internal", `Cannot create sidecar directory: ${directory}`, {
					code: "sidecar.directory_unavailable",
					params: { directory },
				});
			}

			const result = await write();
			if (result.writtenFiles.length > 0) scope.summary.written++;
			else scope.summary.skipped++;

			if (scope.options.skipArtwork !== true) await exportArtwork();
		});
	}

	private async saveSeasonOnce(season: SidecarSeasonRecord, episodeDirectory: string, scope: SaveScope): Promise<void> {
		const seasonKey = `${season.id}:${episodeDirectory}`;
		if (scope.savedSeasons.has(seasonKey)) return;

		scope.savedSeasons.add(seasonKey);
		await this.writeAndExport(
			scope,
			`season:${seasonKey}`,
			episodeDirectory,
			async () =>
				await this.writer.saveSeason({
					seasonId: season.id,
					seasonDirectory: episodeDirectory,
					seasonNumber: season.seasonNumber,
					snapshot: seasonSnapshot(season),
					flavor: scope.flavor,
					policy: scope.options.policy,
				}),
			async () =>
				await this.artwork.saveSeasonArtwork({
					imageId: season.imageId,
					directory: episodeDirectory,
					seasonNumber: season.seasonNumber,
				}),
		);
	}
}
