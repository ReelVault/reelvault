import type {
	BatchSmartPlayResponse,
	MetadataPlaybackProgress,
	StreamPrefs,
	UpdatePlaybackProgress,
	WatchStateBulk,
	WatchStateBulkResult,
	WatchStateScope,
	WatchStatusesResponse,
} from "@reelvault/sdk/common";
import type { EpisodeOrdering, NextUpRules, SpecialsPolicy } from "@/config/playback-rules.config";
import type {
	PlaybackProgressComputeData,
	SmartPlay,
	SmartPlayComputeData,
	SmartPlayOptions,
	SmartPlaySuggestion,
} from "@/modules/streaming/streaming.types";
import { playbackRepository as defaultPlaybackRepository } from "@/repositories/playback.repository";
import {
	playbackEventsRepository as defaultPlaybackEventsRepository,
	type PlaybackEventKind,
} from "@/repositories/playback-events.repository";
import { profilePreferencesRepository as defaultProfilePreferencesRepository } from "@/repositories/profile-preferences.repository";
import { profileStreamPrefsRepository as defaultProfileStreamPrefsRepository } from "@/repositories/profile-stream-prefs.repository";
import { type DatabaseTransaction, unitOfWorkRepository } from "@/repositories/unit-of-work.repository";
import { watchedHistoryRepository as defaultWatchedHistoryRepository } from "@/repositories/watched-history.repository";
import { watchlistRepository as defaultWatchlistRepository } from "@/repositories/watchlist.repository";
import { invalidateProfileCaches } from "@/services/users/cache-invalidation.cache";
import { MAX_STATUSES_IDS } from "@/services/users/watchlist.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { trimAndFilter, unique } from "@/utils/array.utils";
import { assertFound, assertProfileId, DomainError, errorMessage } from "@/utils/domain.errors";
import { createLogger } from "@/utils/logger.utils";
import { invalidateProfileResponseBodies, invalidateProgressResponseBodies } from "@/utils/response-body.cache";
import { runSafely } from "@/utils/safe-execute.utils";
import { buildContinueWatching, type ContinueWatchingCard, type ContinueWatchingQuery } from "./continue-watching.builder";
import { resolveEpisodeOrdering } from "./episode-order";
import { loadMetadataState } from "./metadata-state-rating.utils";
import { isNextUpRejected } from "./next-up-rules.policy";
import { computePlaybackProgress, computeSmartPlay } from "./playback-progress.aggregator";
import { PlaybackProgressPublisher } from "./playback-progress.publisher";
import { normalizeStreamPrefLanguage, resolveProgressState, resolveTracks, toWatchStatus } from "./progress.utils";
import { selectNextEpisodeFileInSeries, smartPlayDisplayByFileId, withSmartPlayDisplay } from "./smart-play.resolver";
import { nextUpEpisodes, resolveSpecialsPolicy } from "./specials-policy";

export type PlaybackProgressRepo = Pick<
	typeof defaultPlaybackRepository,
	| "findProgressUpdateData"
	| "findWatchStateBulkData"
	| "upsertProgress"
	| "upsertProgressBulk"
	| "findMediaFileWithMetadata"
	| "findContinueWatchingData"
	| "findPlaybackProgressAndSmartPlayData"
	| "findSmartPlayBatchData"
	| "deleteProgress"
	| "deleteMetadataProgress"
	| "deleteProgressForFiles"
	| "findExistingMediaFileIds"
	| "dismissContinueWatching"
>;

export type WatchedHistoryRepo = Pick<typeof defaultWatchedHistoryRepository, "recordPlay" | "recordPlays">;
export type WatchlistRepo = Pick<typeof defaultWatchlistRepository, "findWatchlistedIds" | "remove">;

/** Hard cap for the batch smart-play endpoint (guards giant query strings). */
const MAX_BATCH_IDS = 50;

/** One file prepared for the bulk watch-state write. */
interface BulkWatchUpdate {
	fileId: string;
	metadataId: string;
	duration: number;
	position: number;
	completed: boolean;
	audioStreamIndex: number | null;
	subtitleId: string | null;
	/** A play row is written only when the file was not already marked watched. */
	recordsPlay: boolean;
}

/** Playback identity for a progress write, so the recorded event can name the session. */
export interface PlaybackCompletionContext {
	sessionId: string;
	userId?: string | undefined;
	isAutomated?: boolean | undefined;
	/** Set by a terminal write (stop or complete). Heartbeats leave it unset so they never add events. */
	eventKind?: PlaybackEventKind | undefined;
}

export type ProfileStreamPrefsRepo = Pick<typeof defaultProfileStreamPrefsRepository, "upsert" | "findForTitle" | "findByMediaFile">;

export interface ProfilePreferencesRepo {
	getEffective(input: { profileId: string }): Promise<{ continueWatchingMinutes: number; watchlistAutoRemoveWatched: boolean }>;
	getContinueWatchingPins(input: { profileId: string }): Promise<string[]>;
	setContinueWatchingPin(input: { profileId: string; metadataId: string; pinned: boolean }): Promise<void>;
	getSeriesSpecialsPolicies(input: { profileId: string }): Promise<Record<string, SpecialsPolicy>>;
	getSeriesEpisodeOrders(input: { profileId: string }): Promise<Record<string, EpisodeOrdering>>;
	getNextUpRules(input: { profileId: string }): Promise<NextUpRules>;
	getSmartPlayPreferences: typeof defaultProfilePreferencesRepository.getSmartPlayPreferences;
}

export interface PlaybackProgressPublisherDependency {
	publishUpdate(event: Parameters<PlaybackProgressPublisher["publishUpdate"]>[0]): void;
}

/** Runs the writes of one logical update in a single database transaction. */
export type RunTransaction = <T>(work: (tx: DatabaseTransaction | undefined) => Promise<T>) => Promise<T>;

export interface ServiceDependencies {
	playbackRepository: PlaybackProgressRepo;
	playbackEventsRepository: Pick<typeof defaultPlaybackEventsRepository, "insert" | "hasTerminalEvent">;
	watchedHistoryRepository: WatchedHistoryRepo;
	profileStreamPrefsRepository: ProfileStreamPrefsRepo;
	profilePreferencesRepository: ProfilePreferencesRepo;
	watchlistRepository: WatchlistRepo;
	publisher: PlaybackProgressPublisherDependency;
	runTransaction: RunTransaction;
}

const defaultDependencies: ServiceDependencies = {
	playbackRepository: defaultPlaybackRepository,
	playbackEventsRepository: defaultPlaybackEventsRepository,
	watchedHistoryRepository: defaultWatchedHistoryRepository,
	profileStreamPrefsRepository: defaultProfileStreamPrefsRepository,
	profilePreferencesRepository: defaultProfilePreferencesRepository,
	watchlistRepository: defaultWatchlistRepository,
	publisher: new PlaybackProgressPublisher(),
	runTransaction: (work) => unitOfWorkRepository.run(work),
};

class PlaybackProgressService {
	readonly serviceName = "PlaybackProgressService";
	readonly logger = createLogger("PlaybackProgressService");

	private readonly dependencies: ServiceDependencies;

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async updatePlaybackProgress(
		fileId: string,
		body: UpdatePlaybackProgress,
		profileId?: string,
		context?: PlaybackCompletionContext,
	): Promise<{ success: true }> {
		return await runSafely(this, "updatePlaybackProgress", async () => {
			const { playbackRepository, playbackEventsRepository, watchedHistoryRepository, publisher, runTransaction } = this.dependencies;
			assertProfileId(profileId);
			const { mediaFile, existingProgress } = await playbackRepository.findProgressUpdateData(fileId, profileId);
			assertFound(mediaFile, "MediaFile", fileId);

			const duration = mediaFile.duration ?? 0;
			const { position, completed } = resolveProgressState(body, duration);
			const tracks = resolveTracks(body, existingProgress);
			const completesTitle = completed && !existingProgress?.completed;

			// The progress row, its history row and its terminal event are one unit: if any write fails, the progress
			// must not stay marked completed, or a retry would see "already completed" and never record the play.
			await runTransaction(async (tx) => {
				await playbackRepository.upsertProgress({
					profileId,
					fileId,
					position,
					duration,
					completed,
					audioStreamIndex: tracks.audioStreamIndex,
					subtitleId: tracks.subtitleId,
					tx,
				});

				if (completesTitle) {
					await watchedHistoryRepository.recordPlay(
						{
							profileId,
							mediaFileId: fileId,
							durationWatched: position,
							isFullWatch: true,
						},
						tx,
					);
				}

				// A terminal write adds exactly one event; ordinary heartbeats leave
				// eventKind unset and, until the title completes, add nothing. The
				// session check lives in this transaction so a session-end stop that
				// committed first cannot make this completion a duplicate.
				if (context && (context.eventKind || completesTitle) && !(await playbackEventsRepository.hasTerminalEvent(context.sessionId, tx))) {
					await playbackEventsRepository.insert(
						{
							profileId,
							mediaFileId: fileId,
							metadataId: mediaFile.metadataId,
							sessionId: context.sessionId,
							eventKind: context.eventKind ?? "complete",
							position,
							duration,
							isAutomated: context.isAutomated ?? false,
						},
						tx,
					);
				}
			});

			if (completesTitle) await this.removeWatchedTitleFromWatchlist(profileId, mediaFile.metadataId);

			await this.saveStreamPreferences(body, profileId, mediaFile.metadataId);
			this.publishCompletion(fileId, profileId, position, completesTitle, context);

			publisher.publishUpdate({
				profileId,
				mediaFileId: fileId,
				position,
				duration,
				completed,
				audioStreamIndex: tracks.audioStreamIndex,
				subtitleId: tracks.subtitleId,
			});

			// A finished title changes recommendations, insights and "wrapped" — their caches are per profile, and
			// that invalidation also drops the profile's response bodies. A terminal stop changes the whole
			// progress surface; an ordinary heartbeat only changes the progress-bearing bodies.
			if (completesTitle) invalidateProfileCaches(profileId);
			else if (context?.eventKind) invalidateProfileResponseBodies(profileId);
			else invalidateProgressResponseBodies(profileId);

			return { success: true };
		});
	}

	/** Language choices carry over to the whole title; undefined means this update did not touch them. */
	private async saveStreamPreferences(body: UpdatePlaybackProgress, profileId: string, metadataId: string): Promise<void> {
		if (body.audioLanguage === undefined && body.subtitleLanguage === undefined) return;

		await this.dependencies.profileStreamPrefsRepository.upsert({
			profileId,
			metadataId,
			audioLanguage: body.audioLanguage === undefined ? undefined : normalizeStreamPrefLanguage(body.audioLanguage),
			subtitleLanguage: body.subtitleLanguage === undefined ? undefined : normalizeStreamPrefLanguage(body.subtitleLanguage),
		});
	}

	/** Emits only a first completion, after the progress and history rows have committed. */
	private publishCompletion(
		fileId: string,
		profileId: string,
		position: number,
		completesTitle: boolean,
		context: PlaybackCompletionContext | undefined,
	): void {
		if (!(completesTitle && context)) return;

		pluginEventBus.publish("playback.completed", {
			sessionId: context.sessionId,
			mediaFileId: fileId,
			profileId,
			position,
			...(context.userId ? { userId: context.userId } : {}),
			...(context.isAutomated === undefined ? {} : { isAutomated: context.isAutomated }),
		});
	}

	/** Language preferences saved for the title/series this file belongs to (for pre-selecting tracks on the next episode). */
	async getStreamPrefs(fileId: string, profileId?: string): Promise<StreamPrefs | null> {
		return await runSafely(this, "getStreamPrefs", async () => {
			assertProfileId(profileId);
			// One LEFT JOIN resolves file→metadata→prefs (was two chained selects).
			const resolved = await this.dependencies.profileStreamPrefsRepository.findByMediaFile(fileId, profileId);
			assertFound(resolved, "MediaFile", fileId);

			return resolved.prefs;
		});
	}

	/** Takes a title off the watchlist once it is watched, when the profile has asked for that. */
	private async removeWatchedTitleFromWatchlist(profileId: string, metadataId: string): Promise<void> {
		const { profilePreferencesRepository, watchlistRepository } = this.dependencies;
		const preferences = await profilePreferencesRepository.getEffective({ profileId });
		if (!preferences.watchlistAutoRemoveWatched) return;

		const progress = await this.getPlaybackProgress(metadataId, profileId);
		if (progress.status !== "watched") return;

		await watchlistRepository.remove(profileId, metadataId);
		invalidateProfileResponseBodies(profileId);
	}

	async dismissContinueWatching(metadataId: string, profileId?: string): Promise<{ success: true }> {
		return await runSafely(this, "dismissContinueWatching", async () => {
			assertProfileId(profileId);
			await this.dependencies.playbackRepository.dismissContinueWatching(profileId, metadataId);
			invalidateProfileResponseBodies(profileId);

			return { success: true };
		});
	}

	/**
	 * Marks files watched (finished, exactly as the single update would) or
	 * unwatched (their progress rows are removed). Every id is checked before
	 * anything is written, so an unknown id changes nothing. The watched path
	 * writes all rows and their history entries in one transaction: a 500-id
	 * batch is a handful of statements, not one round trip per file.
	 */
	async setWatchStateBulk(body: WatchStateBulk, profileId?: string): Promise<WatchStateBulkResult> {
		return await runSafely(this, "setWatchStateBulk", async () => {
			assertProfileId(profileId);
			const fileIds = unique(body.mediaFileIds);

			if (body.watched) await this.applyBulkWatchState(fileIds, profileId);
			else await this.applyBulkUnwatchState(fileIds, profileId);

			invalidateProfileResponseBodies(profileId);

			return { updated: fileIds.length };
		});
	}

	/** The watched half of {@link setWatchStateBulk}: one read, one transaction, one title check per title. */
	private async applyBulkWatchState(fileIds: string[], profileId: string): Promise<void> {
		const { playbackRepository, watchedHistoryRepository, runTransaction, publisher } = this.dependencies;
		const updates = await this.prepareBulkWatchUpdates(fileIds, profileId);

		await runTransaction(async (tx) => {
			await playbackRepository.upsertProgressBulk({ profileId, rows: updates, tx });
			await watchedHistoryRepository.recordPlays(
				updates
					.filter((update) => update.recordsPlay)
					.map((update) => ({
						profileId,
						mediaFileId: update.fileId,
						durationWatched: update.position,
						isFullWatch: true,
					})),
				tx,
			);
		});

		for (const update of updates) {
			publisher.publishUpdate({
				profileId,
				mediaFileId: update.fileId,
				position: update.position,
				duration: update.duration,
				completed: update.completed,
				audioStreamIndex: update.audioStreamIndex,
				subtitleId: update.subtitleId,
			});
		}

		// One title check per affected title instead of one per file.
		const touchedTitles = unique(updates.filter((update) => update.recordsPlay).map((update) => update.metadataId));
		for (const metadataId of touchedTitles) {
			await this.removeWatchedTitleFromWatchlist(profileId, metadataId);
		}
		// A finished title changes recommendations, insights and "wrapped".
		if (touchedTitles.length > 0) invalidateProfileCaches(profileId);
	}

	/** Files and the profile's saved rows in one read; the first unknown id throws `entity.not_found`. */
	private async prepareBulkWatchUpdates(fileIds: string[], profileId: string): Promise<BulkWatchUpdate[]> {
		const rows = await this.dependencies.playbackRepository.findWatchStateBulkData(profileId, fileIds);
		const rowsById = new Map(rows.map((row) => [row.id, row] as const));

		const updates: BulkWatchUpdate[] = [];
		for (const fileId of fileIds) {
			const row = rowsById.get(fileId);
			if (!row) {
				throw new DomainError("not_found", `MediaFile not found: ${fileId}`, {
					code: "entity.not_found",
					params: { entityType: "MediaFile", entityId: fileId },
				});
			}

			// "Mark watched" writes MAX_SAFE_INTEGER. The single-update rule also
			// handles a file with no known duration: it stores position 0 instead
			// of a bogus value and still marks the row complete.
			const duration = row.duration ?? 0;
			const { position, completed } = resolveProgressState({ position: Number.MAX_SAFE_INTEGER }, duration);
			updates.push({
				fileId,
				metadataId: row.metadataId,
				duration,
				position,
				completed,
				audioStreamIndex: row.audioStreamIndex,
				subtitleId: row.subtitleId,
				recordsPlay: row.completed !== true,
			});
		}

		return updates;
	}

	/** The unwatched half of {@link setWatchStateBulk}: precheck every id, then one delete. */
	private async applyBulkUnwatchState(fileIds: string[], profileId: string): Promise<void> {
		const { playbackRepository } = this.dependencies;
		const existing = await playbackRepository.findExistingMediaFileIds(fileIds);
		const missing = fileIds.find((fileId) => !existing.has(fileId));
		if (missing !== undefined) {
			throw new DomainError("not_found", `MediaFile not found: ${missing}`, {
				code: "entity.not_found",
				params: { entityType: "MediaFile", entityId: missing },
			});
		}

		await playbackRepository.deleteProgressForFiles(profileId, fileIds);
	}

	/** `scope: "file"` resets only this file; `"title"` resets every file of its title (all versions, all episodes of a series). */
	async resetPlaybackProgress(fileId: string, profileId?: string, scope: WatchStateScope = "title"): Promise<{ success: true }> {
		return await runSafely(this, "resetPlaybackProgress", async () => {
			const { playbackRepository } = this.dependencies;
			assertProfileId(profileId);
			const mediaFile = await playbackRepository.findMediaFileWithMetadata(fileId);
			if (scope === "title" && mediaFile?.metadataId) {
				await playbackRepository.deleteMetadataProgress(profileId, mediaFile.metadataId);
			} else {
				await playbackRepository.deleteProgress(profileId, fileId);
			}

			invalidateProfileResponseBodies(profileId);

			return { success: true };
		});
	}

	computePlaybackProgress(data: PlaybackProgressComputeData): MetadataPlaybackProgress {
		return computePlaybackProgress(data);
	}

	computeSmartPlay(data: SmartPlayComputeData, options: SmartPlayOptions = {}): SmartPlay {
		return computeSmartPlay(data, options);
	}

	/**
	 * Progress and smart play of one title, plus — when the caller names the
	 * episode it is showing — the file of the episode that follows it. The
	 * follow-up comes from the same load, so the playback view needs no second
	 * read for its "next episode" suggestion.
	 */
	async getPlaybackOverview(
		metadataId: string,
		profileId?: string,
		currentEpisode?: { id: string; seasonId: string },
	): Promise<{ progress: MetadataPlaybackProgress; smartPlay: SmartPlay; nextEpisode: SmartPlaySuggestion | null }> {
		return await runSafely(this, "getPlaybackOverview", async () => {
			assertProfileId(profileId);
			const [data, policies, rules, orders] = await Promise.all([
				this.loadProgressAndSmartPlayData(metadataId, profileId),
				this.dependencies.profilePreferencesRepository.getSeriesSpecialsPolicies({ profileId }),
				this.dependencies.profilePreferencesRepository.getNextUpRules({ profileId }),
				this.dependencies.profilePreferencesRepository.getSeriesEpisodeOrders({ profileId }),
			]);
			const policy = resolveSpecialsPolicy(policies, metadataId);
			const ordering = resolveEpisodeOrdering(orders, metadataId, data.metadata.numberingMode);

			let nextEpisode: SmartPlaySuggestion | null = null;
			if (currentEpisode && !isNextUpRejected(rules, metadataId)) {
				const nextFileId = selectNextEpisodeFileInSeries(
					nextUpEpisodes(data.episodes, policy),
					data.seasons,
					data.mediaFiles,
					currentEpisode,
					ordering,
				);
				if (nextFileId) {
					const displayByFileId = smartPlayDisplayByFileId({
						seriesTitle: data.metadata.title,
						releaseDate: data.metadata.releaseDate,
						seasons: data.seasons,
						episodes: data.episodes,
						mediaFiles: data.mediaFiles,
					});
					nextEpisode = withSmartPlayDisplay({ type: "next_episode", mediaFileId: nextFileId }, displayByFileId.get(nextFileId));
				}
			}

			return {
				progress: computePlaybackProgress(data),
				smartPlay: computeSmartPlay(data, { metadataId, specialsPolicy: policy, nextUpRules: rules, episodeOrder: ordering }),
				nextEpisode,
			};
		});
	}

	async getPlaybackProgress(metadataId: string, profileId?: string) {
		return await runSafely(this, "getPlaybackProgress", () =>
			loadMetadataState(metadataId, profileId, () => this.loadProgressAndSmartPlayData(metadataId, profileId)),
		);
	}

	async getContinueWatching(profileId?: string, limit = 12, query: ContinueWatchingQuery = {}): Promise<{ data: ContinueWatchingCard[] }> {
		return await runSafely(this, "getContinueWatching", async () => {
			const { playbackRepository, profilePreferencesRepository } = this.dependencies;
			assertProfileId(profileId);
			const [data, preferences, pinnedIds, specialsPolicies, episodeOrders] = await Promise.all([
				playbackRepository.findContinueWatchingData(profileId, limit),
				profilePreferencesRepository.getEffective({ profileId }),
				profilePreferencesRepository.getContinueWatchingPins({ profileId }),
				profilePreferencesRepository.getSeriesSpecialsPolicies({ profileId }),
				profilePreferencesRepository.getSeriesEpisodeOrders({ profileId }),
			]);
			const options = { sort: query, pinnedIds, includeDismissed: query.includeDismissed ?? false, specialsPolicies, episodeOrders };

			return { data: buildContinueWatching(data, limit, preferences.continueWatchingMinutes * 60, options) };
		});
	}

	async setContinueWatchingPin(metadataId: string, pinned: boolean, profileId?: string): Promise<{ success: true }> {
		return await runSafely(this, "setContinueWatchingPin", async () => {
			assertProfileId(profileId);
			await this.dependencies.profilePreferencesRepository.setContinueWatchingPin({ profileId, metadataId, pinned });
			invalidateProfileResponseBodies(profileId);

			return { success: true };
		});
	}

	async getSmartPlay(metadataId: string, profileId?: string): Promise<SmartPlay> {
		return await runSafely(this, "getSmartPlay", async () => {
			assertProfileId(profileId);
			const [data, policies, rules, orders] = await Promise.all([
				this.loadProgressAndSmartPlayData(metadataId, profileId),
				this.dependencies.profilePreferencesRepository.getSeriesSpecialsPolicies({ profileId }),
				this.dependencies.profilePreferencesRepository.getNextUpRules({ profileId }),
				this.dependencies.profilePreferencesRepository.getSeriesEpisodeOrders({ profileId }),
			]);

			const policy = resolveSpecialsPolicy(policies, metadataId);
			const order = resolveEpisodeOrdering(orders, metadataId, data.metadata.numberingMode);
			const options = { metadataId, specialsPolicy: policy, nextUpRules: rules, episodeOrder: order };

			return computeSmartPlay(data, options);
		});
	}

	/** The playback view and the progress read share one dataset so their results cannot drift. */
	private async loadProgressAndSmartPlayData(metadataId: string, profileId: string | undefined) {
		return await this.loadTitleProgressData(metadataId, profileId, (resolvedProfileId) =>
			this.dependencies.playbackRepository.findPlaybackProgressAndSmartPlayData(metadataId, resolvedProfileId),
		);
	}

	/** Shared title-progress load: active profile, repository fetch and existence check. */
	private async loadTitleProgressData<T>(
		metadataId: string,
		profileId: string | undefined,
		load: (profileId: string) => Promise<T | null | undefined>,
	): Promise<T> {
		assertProfileId(profileId);
		const data = await load(profileId);
		assertFound(data, "Metadata", metadataId);

		return data;
	}

	/** Batch watch state — one request for every card of a grid. Unknown ids read as unwatched. */
	async getWatchStatuses(metadataIds: string[], profileId?: string): Promise<WatchStatusesResponse> {
		return await runSafely(this, "getWatchStatuses", async () => {
			assertProfileId(profileId);
			const ids = unique(metadataIds).slice(0, MAX_STATUSES_IDS);
			if (ids.length === 0) return { statuses: [] };

			const batch = await this.dependencies.playbackRepository.findSmartPlayBatchData(ids, profileId);

			return { statuses: batch.map(({ metadataId, data }) => toWatchStatus(metadataId, data ? computePlaybackProgress(data) : null)) };
		});
	}

	/** Batch smart play + watchlist flags — one request for a whole grid of cards. */
	async getSmartPlayBatch(metadataIds: string[], profileId?: string): Promise<BatchSmartPlayResponse> {
		return await runSafely(this, "getSmartPlayBatch", async () => {
			assertProfileId(profileId);
			const ids = unique(trimAndFilter(metadataIds)).slice(0, MAX_BATCH_IDS);
			if (ids.length === 0) return { suggestions: [] };
			// The batch statement carries the watchlist flags for the same id list.
			// Only a failed batch falls back to the separate watchlist read, so an
			// outage still reports flags for suggestion-less cards (previous behavior).
			const [preferences, batch] = await Promise.all([
				this.dependencies.profilePreferencesRepository.getSmartPlayPreferences({ profileId }),
				this.dependencies.playbackRepository.findSmartPlayBatchData(ids, profileId).catch((error: unknown) => {
					this.logger.warn("Smart-play batch read failed — reading the watchlist flags separately", { error: errorMessage(error) });

					return null;
				}),
			]);
			let watchlisted: Set<string>;
			if (batch) {
				watchlisted = new Set(batch.filter((entry) => entry.inWatchlist).map((entry) => entry.metadataId));
			} else {
				watchlisted = await this.dependencies.watchlistRepository.findWatchlistedIds(profileId, ids).catch((error: unknown) => {
					this.logger.warn("Watchlist flags read failed — reporting no card as watchlisted", { error: errorMessage(error) });

					return new Set<string>();
				});
			}
			const suggestionByMetadataId = new Map<string, SmartPlaySuggestion | null>();
			for (const entry of batch ?? []) {
				if (!entry.data) {
					suggestionByMetadataId.set(entry.metadataId, null);
					continue;
				}

				const { metadataId } = entry;
				const policy = resolveSpecialsPolicy(preferences.policies, metadataId);
				const order = resolveEpisodeOrdering(preferences.episodeOrders, metadataId, entry.data.metadata.numberingMode);
				const options = { metadataId, specialsPolicy: policy, nextUpRules: preferences.rules, episodeOrder: order };
				suggestionByMetadataId.set(metadataId, computeSmartPlay(entry.data, options).suggestion);
			}

			return {
				suggestions: ids.map((metadataId) => ({
					metadataId,
					suggestion: suggestionByMetadataId.get(metadataId) ?? null,
					inWatchlist: watchlisted.has(metadataId),
				})),
			};
		});
	}
}

export const playbackProgressService = new PlaybackProgressService();

export { PlaybackProgressService };
