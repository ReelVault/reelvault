import type { EpisodeOrdering, NextUpRules, SpecialsPolicy } from "@/config/playback-rules.config";
import { episodesRepository } from "@/repositories/catalog/episodes.repository";
import { playbackRepository as defaultPlaybackRepository } from "@/repositories/playback/playback.repository";
import { profilePreferencesRepository as defaultProfilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { isProgressCompleted, latestProgressByEpisode } from "@/services/playback/progress/progress.utils";
import { resumePositionSeconds } from "@/services/playback/progress/resume-position.utils";
import { findMostRecentProgress } from "@/services/playback/smart-play/smart-play.resolver";
import { isSpecialEpisode, nextUpEpisodes, resolveSpecialsPolicy } from "@/services/playback/smart-play/specials.policy";
import { allowedMetadataIdsForProfile } from "@/services/users/ratings/profile-rating.service";
import { groupBy, toMap } from "@/utils/array/array.utils";
import { assertFound, assertProfileId } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { selectPreferredMediaFile } from "@/utils/media/preferred-media-file.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { orderEpisodes, resolveEpisodeOrdering } from "./episode-order.resolver";
import { isNextUpRejected, isRewatching, selectNextUpProgress } from "./next-up-rules.policy";

type SeriesData = NonNullable<Awaited<ReturnType<typeof defaultPlaybackRepository.findPlaybackProgressAndSmartPlayData>>>;
type ProgressRow = SeriesData["progressRows"][number];
type MediaFileRow = SeriesData["mediaFiles"][number];
type FilesByEpisode = Map<string, MediaFileRow[]>;

export type UpNextReason = "resume" | "unwatched" | "next_episode" | "rewatch";

/** One episode of the effective series order, with the viewer's state attached. */
export interface QueueEpisode {
	id: string;
	seasonNumber: number;
	episodeNumber: number;
	title: string | null;
	mediaFileId: string | null;
	progress: ProgressRow | null;
}

export interface EpisodeSummary {
	episodeId: string;
	mediaFileId: string | null;
	title: string | null;
	seasonNumber: number;
	episodeNumber: number;
	available: boolean;
	resumePositionSeconds: number | null;
}

export interface UpNextEntry extends EpisodeSummary {
	reason: UpNextReason;
}

export interface SessionQueue {
	position: number;
	total: number;
}

export interface EpisodeNeighbors {
	metadataId: string;
	episodeId: string;
	previous: EpisodeSummary | null;
	next: EpisodeSummary | null;
}

export interface SeriesProgress {
	metadataId: string;
	watched: number;
	total: number;
	percent: number;
	nextEpisode: EpisodeSummary | null;
	lastWatchedEpisode: EpisodeSummary | null;
}

interface QueueStart {
	index: number;
	reason: UpNextReason;
}

export interface EpisodeQueueRepo {
	findPlaybackProgressAndSmartPlayData: typeof defaultPlaybackRepository.findPlaybackProgressAndSmartPlayData;
}

export interface EpisodeQueuePreferencesRepo {
	getSeriesSpecialsPolicies(input: { profileId: string }): Promise<Record<string, SpecialsPolicy>>;
	getSeriesEpisodeOrders(input: { profileId: string }): Promise<Record<string, EpisodeOrdering>>;
	getNextUpRules(input: { profileId: string }): Promise<NextUpRules>;
}

export interface EpisodeQueueDependencies {
	repository: EpisodeQueueRepo;
	preferences: EpisodeQueuePreferencesRepo;
}

const defaultDependencies: EpisodeQueueDependencies = {
	repository: defaultPlaybackRepository,
	preferences: defaultProfilePreferencesRepository,
};

/** The viewer's latest progress row per episode; rows for files outside the series are ignored. */
function latestProgressForFiles(filesByEpisode: ReadonlyMap<string, MediaFileRow[]>, progressRows: readonly ProgressRow[]) {
	return latestProgressByEpisode(progressRows, (row, episodeId) =>
		(filesByEpisode.get(episodeId) ?? []).some((file) => file.id === row.mediaFileId),
	);
}

/** Episodes in the effective order, with specials handled by the profile's policy. */
export function buildEffectiveOrder(
	data: SeriesData,
	policy: SpecialsPolicy,
	ordering: EpisodeOrdering,
	filesByEpisode: FilesByEpisode = groupBy(data.mediaFiles, (file) => file.episodeId),
): QueueEpisode[] {
	const seasonNumberById = toMap(
		data.seasons,
		(season) => season.id,
		(season) => season.seasonNumber,
	);
	const built = nextUpEpisodes(data.episodes, policy).map((episode) => ({
		id: episode.id,
		seasonNumber:
			policy === "seasonZero" && isSpecialEpisode(episode) ? 0 : (seasonNumberById.get(episode.seasonId) ?? Number.MAX_SAFE_INTEGER),
		episodeNumber: episode.episodeNumber,
		absoluteNumber: episode.absoluteNumber ?? null,
		title: episode.title ?? null,
		mediaFileId: selectPreferredMediaFile(filesByEpisode.get(episode.id) ?? [])?.id ?? null,
		progress: null,
	}));

	return orderEpisodes(built, ordering);
}

/** Attaches the viewer's latest progress row per episode; rows for files outside the series are ignored. */
export function attachProgress(
	queue: readonly QueueEpisode[],
	data: SeriesData,
	progressRows: readonly ProgressRow[],
	filesByEpisode: FilesByEpisode = groupBy(data.mediaFiles, (file) => file.episodeId),
): QueueEpisode[] {
	const byEpisode = latestProgressForFiles(filesByEpisode, progressRows);

	return queue.map((episode) => ({ ...episode, progress: byEpisode.get(episode.id) ?? null }));
}

/**
 * Attaches progress in place to a queue this call just built, and hands back the
 * per-episode progress map so callers do not rebuild it from the queue.
 */
function attachProgressToBuiltQueue(
	queue: QueueEpisode[],
	filesByEpisode: FilesByEpisode,
	progressRows: readonly ProgressRow[],
): { queue: QueueEpisode[]; progressByEpisode: Map<string, ProgressRow> } {
	const progressByEpisode = latestProgressForFiles(filesByEpisode, progressRows);
	for (const episode of queue) episode.progress = progressByEpisode.get(episode.id) ?? null;

	return { queue, progressByEpisode };
}

/** Progress rows that may drive Next Up, after the profile's days-back cap and rewatch rule. */
export function eligibleProgress(
	data: SeriesData,
	metadataId: string,
	rules: NextUpRules,
	queue: readonly QueueEpisode[],
	now: Date,
): ProgressRow[] {
	const everWatched = new Set<string>();
	for (const row of data.progressRows) {
		if (row.completed && row.episodeId) everWatched.add(row.episodeId);
	}

	return selectNextUpProgress({
		rules,
		metadataId,
		now,
		progressRows: data.progressRows,
		allEpisodesWatched: queue.length > 0 && queue.every((episode) => everWatched.has(episode.id)),
	});
}

/** Where the queue starts and why: resume, the first unwatched episode, or a rewatch. */
export function findQueueStart(
	queue: readonly QueueEpisode[],
	rules: NextUpRules,
	metadataId: string,
	progressByEpisode?: ReadonlyMap<string, ProgressRow>,
): QueueStart | null {
	if (isNextUpRejected(rules, metadataId)) return null;

	let progressById = progressByEpisode;
	if (!progressById) {
		const byEpisode = new Map<string, ProgressRow>();
		for (const episode of queue) {
			if (episode.progress) byEpisode.set(episode.id, episode.progress);
		}
		progressById = byEpisode;
	}
	const recent = findMostRecentProgress(queue, progressById);
	if (recent) {
		if (!isProgressCompleted(recent.progress) && recent.progress.position > 0) {
			return { index: queue.indexOf(recent.episode), reason: "resume" };
		}

		const index = queue.indexOf(recent.episode) + 1;
		if (index < queue.length) return { index, reason: "next_episode" };

		return isRewatching(rules, metadataId) && queue.length > 0 ? { index: 0, reason: "rewatch" } : null;
	}

	const firstUnwatched = queue.findIndex((episode) => !(episode.progress && isProgressCompleted(episode.progress)));
	if (firstUnwatched !== -1) return { index: firstUnwatched, reason: "unwatched" };

	return isRewatching(rules, metadataId) && queue.length > 0 ? { index: 0, reason: "rewatch" } : null;
}

export function toEpisodeSummary(episode: QueueEpisode): EpisodeSummary {
	return {
		episodeId: episode.id,
		mediaFileId: episode.mediaFileId,
		title: episode.title,
		seasonNumber: episode.seasonNumber,
		episodeNumber: episode.episodeNumber,
		available: episode.mediaFileId !== null,
		resumePositionSeconds: resumePositionSeconds(episode.progress),
	};
}

class EpisodeQueueService {
	readonly serviceName = "EpisodeQueueService";
	readonly logger = createLogger("EpisodeQueueService");

	private readonly dependencies: EpisodeQueueDependencies;

	constructor(dependencies: EpisodeQueueDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async getUpNext(metadataId: string, profileId: string | undefined, limit: number, now: Date = new Date()): Promise<UpNextEntry[]> {
		return await runSafely(this, "getUpNext", async () => {
			assertProfileId(profileId);
			const { queue, progressByEpisode, rules } = await this.loadSeries(metadataId, profileId, now);
			const start = findQueueStart(queue, rules, metadataId, progressByEpisode);
			if (!start) return [];

			const entries: UpNextEntry[] = [];
			for (const episode of queue.slice(start.index)) {
				if (entries.length >= limit) break;
				entries.push({ ...toEpisodeSummary(episode), reason: entries.length === 0 ? start.reason : "next_episode" });
			}

			return entries;
		});
	}

	async getSessionQueue(metadataId: string, episodeId: string | null, profileId: string | undefined): Promise<SessionQueue> {
		return await runSafely(this, "getSessionQueue", async () => {
			assertProfileId(profileId);
			const { queue } = await this.loadSeries(metadataId, profileId);
			const index = episodeId ? queue.findIndex((episode) => episode.id === episodeId) : -1;
			if (index === -1) return { position: 1, total: 1 };

			return { position: index + 1, total: queue.length };
		});
	}

	async getNeighbors(metadataId: string, episodeId: string, profileId: string | undefined): Promise<EpisodeNeighbors> {
		return await runSafely(this, "getNeighbors", async () => {
			assertProfileId(profileId);
			const { queue } = await this.loadSeries(metadataId, profileId);

			return this.neighborsFromQueue(queue, metadataId, episodeId);
		});
	}

	/** Neighbors of an episode whose series is not known to the caller. */
	async getNeighborsOfEpisode(episodeId: string, profileId: string | undefined): Promise<EpisodeNeighbors> {
		return await runSafely(this, "getNeighborsOfEpisode", async () => {
			assertProfileId(profileId);
			const metadataId = await episodesRepository.findMetadataIdOfEpisode(episodeId);
			assertFound(metadataId, "Episode", episodeId);
			// The route names only the episode, so a title above the ceiling answers the same
			// missing episode as an unknown id instead of revealing the parent title's id.
			if (!(await allowedMetadataIdsForProfile(profileId, [metadataId])).has(metadataId)) assertFound(undefined, "Episode", episodeId);
			const { queue } = await this.loadSeriesData(metadataId, profileId);

			return this.neighborsFromQueue(queue, metadataId, episodeId);
		});
	}

	private neighborsFromQueue(queue: readonly QueueEpisode[], metadataId: string, episodeId: string): EpisodeNeighbors {
		const index = queue.findIndex((episode) => episode.id === episodeId);
		const current = queue[index];
		assertFound(current, "Episode", episodeId);
		const previous = index > 0 ? queue[index - 1] : null;
		const next = index < queue.length - 1 ? queue[index + 1] : null;

		return {
			metadataId,
			episodeId: current.id,
			previous: previous ? toEpisodeSummary(previous) : null,
			next: next ? toEpisodeSummary(next) : null,
		};
	}

	async getProgress(metadataId: string, profileId: string | undefined): Promise<SeriesProgress> {
		return await runSafely(this, "getProgress", async () => {
			assertProfileId(profileId);
			const { progressByEpisode, queue } = await this.loadSeries(metadataId, profileId);
			const watched = queue.filter((episode) => episode.progress && isProgressCompleted(episode.progress)).length;
			const total = queue.length;
			const lastWatched = findMostRecentProgress(queue, progressByEpisode);
			const firstUnwatched = queue.find((episode) => !(episode.progress && isProgressCompleted(episode.progress)));

			return {
				metadataId,
				watched,
				total,
				percent: total === 0 ? 0 : Math.round((watched / total) * 100),
				nextEpisode: firstUnwatched ? toEpisodeSummary(firstUnwatched) : null,
				lastWatchedEpisode: lastWatched ? toEpisodeSummary(lastWatched.episode) : null,
			};
		});
	}

	/** Refuses a series above the profile ceiling as a missing title before any queue read runs. */
	private async loadSeries(metadataId: string, profileId: string, now?: Date) {
		if (!(await allowedMetadataIdsForProfile(profileId, [metadataId])).has(metadataId)) assertFound(undefined, "Metadata", metadataId);

		return await this.loadSeriesData(metadataId, profileId, now);
	}

	/** One data statement plus the profile's cached playback preferences. */
	private async loadSeriesData(metadataId: string, profileId: string, now?: Date) {
		const { repository, preferences } = this.dependencies;
		const [data, policies, orders, rules] = await Promise.all([
			repository.findPlaybackProgressAndSmartPlayData(metadataId, profileId),
			preferences.getSeriesSpecialsPolicies({ profileId }),
			preferences.getSeriesEpisodeOrders({ profileId }),
			preferences.getNextUpRules({ profileId }),
		]);
		assertFound(data, "Metadata", metadataId);
		const policy = resolveSpecialsPolicy(policies, metadataId);
		const ordering = resolveEpisodeOrdering(orders, metadataId, data.metadata.numberingMode);
		const filesByEpisode = groupBy(data.mediaFiles, (file) => file.episodeId);
		const ordered = buildEffectiveOrder(data, policy, ordering, filesByEpisode);
		const progressRows = now ? eligibleProgress(data, metadataId, rules, ordered, now) : data.progressRows;
		const attached = attachProgressToBuiltQueue(ordered, filesByEpisode, progressRows);

		return { data, queue: attached.queue, progressByEpisode: attached.progressByEpisode, rules };
	}
}

export const episodeQueueService = new EpisodeQueueService();

export { EpisodeQueueService };
