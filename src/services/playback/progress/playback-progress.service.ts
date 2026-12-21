import type {
	BatchSmartPlayResponse,
	ContinueWatchingQuery,
	EpisodeState,
	FieldsQuery,
	PlaybackItemStatus,
	UpdatePlaybackProgress,
	WatchStateBulkIds,
	WatchStateBulkResult,
	WatchStateScope,
	WatchStatus,
} from "@reelvault/sdk/common";

import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import type { SmartPlay, SmartPlaySuggestion } from "@/modules/streaming/streaming.types";
import { computeProgressPercent } from "@/modules/streaming/utils/playback-position.utils";
import { type PlaybackEventKind, playbackEventsRepository } from "@/repositories/playback/playback-events.repository";
import { playbackRepository } from "@/repositories/playback/playback.repository";
import { playlistItemsRepository } from "@/repositories/playlists/playlist-items.repository";
import { type DatabaseTransaction, unitOfWorkRepository } from "@/repositories/shared/unit-of-work.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { profileStreamPrefsRepository } from "@/repositories/users/profiles/profile-stream-prefs.repository";
import { watchedHistoryRepository } from "@/repositories/users/watched-history/watched-history.repository";
import {
	buildContinueWatching,
	type ContinueWatchingRow,
	type LooseOptional,
} from "@/services/playback/continue-watching/continue-watching.builder";
import { resolveEpisodeOrdering } from "@/services/playback/queue/episode-order.resolver";
import { resolveSpecialsPolicy } from "@/services/playback/smart-play/specials.policy";
import { invalidateProfileCaches, type ProfileInvalidationScope } from "@/services/users/profiles/cache-invalidation.cache";
import { assertMetadataExists } from "@/services/users/profiles/metadata-existence.utils";
import { assertTitleAllowedForProfile, assertTitlesAllowedForProfile } from "@/services/users/ratings/content-rating.service";
import { allowedMetadataIdsForProfile } from "@/services/users/ratings/profile-rating.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { trimAndFilter, unique } from "@/utils/array/array.utils";
import { assertFound, assertProfileId, DomainError, errorMessage } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely, type SafeExecuteContext } from "@/utils/safe-execute/safe-execute.utils";

import { setContinueWatchingPin, updateContinueWatchingState } from "./continue-watching-state.service";
import { computeCoreProgress, computePlaybackOverview, computePlaybackProgress, computeSmartPlay } from "./playback-progress.aggregator";
import { PlaybackProgressPublisher } from "./playback-progress.publisher";
import { getPlaybackItemStatus, watchStatusProgress } from "./playback-status.utils";
import { normalizeStreamPrefLanguage, resolveProgressState, resolveTracks, toWatchStatus } from "./progress.utils";

/** Most ids one batch call (smart play or watch status) accepts; a longer list is refused, never cut. */
const MAX_BATCH_IDS = 500;

function assertBatchIds(ids: readonly string[]): void {
	if (ids.length > MAX_BATCH_IDS) {
		throw new DomainError("validation", `A batch accepts at most ${MAX_BATCH_IDS} ids`, {
			code: "validation.id_batch_too_large",
			params: { count: ids.length, max: MAX_BATCH_IDS },
		});
	}
}

/**
 * The bulk watch-state write this service runs: the SDK body (the file ids)
 * plus the direction the route derived from its verb — `bulk-create` marks
 * watched, `bulk-delete` unwatched — which is no longer part of the wire body.
 */
interface WatchStateBulkInput extends WatchStateBulkIds {
	watched: boolean;
}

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

export interface PlaybackProgressPublisherDependency {
	publishUpdate(event: Parameters<PlaybackProgressPublisher["publishUpdate"]>[0]): void;
}

/** Runs the writes of one logical update in a single database transaction. */
export type RunTransaction = <T>(work: (tx: DatabaseTransaction | undefined) => Promise<T>) => Promise<T>;

/** Repositories are imported directly; only what leaves the process is sealed in. */
export interface PlaybackProgressDependencies {
	publisher: PlaybackProgressPublisherDependency;
	runTransaction: RunTransaction;
}

const defaultDependencies: PlaybackProgressDependencies = {
	publisher: new PlaybackProgressPublisher(),
	runTransaction: (work) => unitOfWorkRepository.run(work),
};

const serviceContext: SafeExecuteContext = {
	serviceName: "PlaybackProgressService",
	logger: createLogger("PlaybackProgressService"),
};

/** Language choices carry over to the whole title; undefined means this update did not touch them. */
async function saveStreamPreferences(body: UpdatePlaybackProgress, profileId: string, metadataId: string): Promise<void> {
	if (body.audioLanguage === undefined && body.subtitleLanguage === undefined) return;

	await profileStreamPrefsRepository.upsert({
		profileId,
		metadataId,
		audioLanguage: body.audioLanguage === undefined ? undefined : normalizeStreamPrefLanguage(body.audioLanguage),
		subtitleLanguage: body.subtitleLanguage === undefined ? undefined : normalizeStreamPrefLanguage(body.subtitleLanguage),
	});
}

/** Emits only a first completion, after the progress and history rows have committed. */
function publishCompletion(
	fileId: string,
	profileId: string,
	position: number,
	completesTitle: boolean,
	playbackContext: PlaybackCompletionContext | undefined,
): void {
	if (!(completesTitle && playbackContext)) return;

	pluginEventBus.publish("playback.completed", {
		sessionId: playbackContext.sessionId,
		mediaFileId: fileId,
		profileId,
		position,
		...(playbackContext.userId ? { userId: playbackContext.userId } : {}),
		...(playbackContext.isAutomated === undefined ? {} : { isAutomated: playbackContext.isAutomated }),
	});
}

/** A title above the profile ceiling is indistinguishable from a missing one on every title read. */
async function assertTitleVisibleToProfile(metadataId: string, profileId: string): Promise<void> {
	if (!(await allowedMetadataIdsForProfile(profileId, [metadataId])).has(metadataId)) assertFound(undefined, "Metadata", metadataId);
}

async function loadProgressData(metadataId: string, profileId: string) {
	const data = await playbackRepository.findPlaybackProgressAndSmartPlayData(metadataId, profileId);
	assertFound(data, "Metadata", metadataId);

	return data;
}

/** The progress DTO from the shared title-progress load; the core form skips the per-file fragment. */
async function loadProgressState(metadataId: string, profileId: string | undefined, includeFileProgress = true) {
	assertProfileId(profileId);
	// The progress rows of a hidden title are as invisible as the title itself, and the check
	// runs before any progress read so a restricted read never touches rows its catalog hides.
	// awaits: sequential — the visibility verdict decides whether the progress read runs
	await assertTitleVisibleToProfile(metadataId, profileId);
	const data = await loadProgressData(metadataId, profileId);

	return includeFileProgress ? computePlaybackProgress(data) : computeCoreProgress(data);
}

/** Takes a watched title off every list of the profile whose auto-remove toggle is on. */
async function removeWatchedTitleFromAutoRemoveLists(profileId: string, metadataId: string): Promise<void> {
	// No list auto-removes: the deletion below could only match nothing, so the wide progress read is spared.
	if (!(await playlistItemsRepository.hasAutoRemoveWatchedPlaylist(profileId))) return;

	// A write's own follow-up reads the row it just committed, not a ceiling-filtered view.
	const progress = computePlaybackProgress(await loadProgressData(metadataId, profileId));
	if (progress.status !== "watched") return;

	await playlistItemsRepository.deleteWatchedFromAutoRemovePlaylists(profileId, [metadataId]);
}

/**
 * The bulk form of {@link removeWatchedTitleFromAutoRemoveLists}: one batched progress
 * read and one delete replace the per-title fan-out. The decision is unchanged — a title
 * leaves a list only when that list's auto-remove toggle is on and its status is `watched`.
 */
async function removeWatchedTitlesFromAutoRemoveLists(profileId: string, metadataIds: string[]): Promise<void> {
	if (metadataIds.length === 0) return;

	const batch = await playbackRepository.findSmartPlayBatchData(metadataIds, profileId);
	const watchedIds: string[] = [];
	for (const { metadataId, data } of batch) {
		assertFound(data, "Metadata", metadataId);
		if (computePlaybackProgress(data).status === "watched") watchedIds.push(metadataId);
	}

	await playlistItemsRepository.deleteWatchedFromAutoRemovePlaylists(profileId, watchedIds);
}

/** Files and the profile's saved rows in one read; the first unknown id throws `entity.not_found`. */
async function prepareBulkWatchUpdates(fileIds: string[], profileId: string): Promise<BulkWatchUpdate[]> {
	const rows = await playbackRepository.findWatchStateBulkData(profileId, fileIds);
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

	// Marking watched writes history and progress a filtered read would hide, so the
	// whole batch is refused before the transaction opens. One policy resolution and
	// one rating read cover every title the batch touches.
	await assertTitlesAllowedForProfile(profileId, unique(updates.map((update) => update.metadataId)));

	return updates;
}

/** The unwatched half of {@link setWatchStateBulk}: precheck every id, then one delete. */
async function applyBulkUnwatchState(fileIds: string[], profileId: string): Promise<void> {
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

/** The watched half of {@link setWatchStateBulk}: one read, one transaction, one title check per title. */
async function applyBulkWatchState(fileIds: string[], profileId: string, dependencies: PlaybackProgressDependencies): Promise<number> {
	const updates = await prepareBulkWatchUpdates(fileIds, profileId);

	await dependencies.runTransaction(async (tx) => {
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
		dependencies.publisher.publishUpdate({
			profileId,
			mediaFileId: update.fileId,
			position: update.position,
			duration: update.duration,
			completed: update.completed,
			audioStreamIndex: update.audioStreamIndex,
			subtitleId: update.subtitleId,
		});
	}

	// One batched title check over every affected title instead of one per file.
	const touchedTitles = unique(updates.filter((update) => update.recordsPlay).map((update) => update.metadataId));
	await removeWatchedTitlesFromAutoRemoveLists(profileId, touchedTitles);

	return touchedTitles.length;
}

/** One title's progress data and the preferences that resolve its specials, rules and episode order. */
async function loadTitlePlayback(metadataId: string, profileId: string | undefined) {
	assertProfileId(profileId);
	const [data, policies, rules, orders, allowed] = await Promise.all([
		playbackRepository.findPlaybackProgressAndSmartPlayData(metadataId, profileId),
		profilePreferencesRepository.getSeriesSpecialsPolicies({ profileId }),
		profilePreferencesRepository.getNextUpRules({ profileId }),
		profilePreferencesRepository.getSeriesEpisodeOrders({ profileId }),
		allowedMetadataIdsForProfile(profileId, [metadataId]),
	]);
	if (!allowed.has(metadataId)) assertFound(undefined, "Metadata", metadataId);
	assertFound(data, "Metadata", metadataId);

	return {
		data,
		policy: resolveSpecialsPolicy(policies, metadataId),
		rules,
		order: resolveEpisodeOrdering(orders, metadataId, data.metadata.numberingMode),
	};
}

async function updatePlaybackProgress(
	fileId: string,
	body: UpdatePlaybackProgress,
	profileId: string | undefined,
	playbackContext: PlaybackCompletionContext | undefined,
	dependencies: PlaybackProgressDependencies,
): Promise<{ success: true }> {
	return await runSafely(serviceContext, "updatePlaybackProgress", async () => {
		assertProfileId(profileId);
		// Live heartbeats and the player's progress write are deliberately not rating-guarded: the
		// write arrives after playback started, so a refusal would only lose the position and the
		// completion row of a stream the server already serves (and a ceiling changed mid-session
		// would leave that stream unable to report anything). The profile rating ceiling filters
		// reads and guards manual watch-state writes (lists, ratings, history, bulk mark-watched);
		// stopping playback is the `blockPlayback` policy rule, checked when a stream session starts.
		const { mediaFile, existingProgress } = await playbackRepository.findProgressUpdateData(fileId, profileId);
		assertFound(mediaFile, "MediaFile", fileId);

		const duration = mediaFile.duration ?? 0;
		const { position, completed } = resolveProgressState(body, duration);
		const tracks = resolveTracks(body, existingProgress);
		const completesTitle = completed && !existingProgress?.completed;

		// The progress row, its history row and its terminal event are one unit: if any write fails, the progress
		// must not stay marked completed, or a retry would see "already completed" and never record the play.
		await dependencies.runTransaction(async (tx) => {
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
			// partial unique index arbitrates inside this transaction, so a
			// session-end stop that committed first makes this insert add nothing.
			if (playbackContext && (playbackContext.eventKind || completesTitle)) {
				await playbackEventsRepository.insertTerminalIfAbsent(
					{
						profileId,
						mediaFileId: fileId,
						metadataId: mediaFile.metadataId,
						sessionId: playbackContext.sessionId,
						eventKind: playbackContext.eventKind ?? "complete",
						position,
						duration,
						isAutomated: playbackContext.isAutomated ?? false,
					},
					tx,
				);
			}
		});

		if (completesTitle) await removeWatchedTitleFromAutoRemoveLists(profileId, mediaFile.metadataId);

		await saveStreamPreferences(body, profileId, mediaFile.metadataId);
		publishCompletion(fileId, profileId, position, completesTitle, playbackContext);

		dependencies.publisher.publishUpdate({
			profileId,
			mediaFileId: fileId,
			position,
			duration,
			completed,
			audioStreamIndex: tracks.audioStreamIndex,
			subtitleId: tracks.subtitleId,
		});

		// A finished title changes recommendations, insights and "wrapped"; a terminal
		// stop changes the whole progress surface; a heartbeat only its progress bodies.
		let scope: ProfileInvalidationScope = "progress";
		if (completesTitle) scope = "full";
		else if (playbackContext?.eventKind) scope = "bodies";
		invalidateProfileCaches(profileId, scope);

		return { success: true };
	});
}

async function dismissContinueWatching(metadataId: string, profileId?: string): Promise<{ success: true }> {
	return await runSafely(serviceContext, "dismissContinueWatching", async () => {
		assertProfileId(profileId);
		// awaits: sequential — an unknown or hidden title is refused before anything is written
		await assertMetadataExists([metadataId]);
		await assertTitleAllowedForProfile(profileId, metadataId);
		await playbackRepository.dismissContinueWatching(profileId, metadataId);
		invalidateProfileCaches(profileId, "bodies");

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
async function setWatchStateBulk(
	body: WatchStateBulkInput,
	profileId: string | undefined,
	dependencies: PlaybackProgressDependencies,
): Promise<WatchStateBulkResult> {
	return await runSafely(serviceContext, "setWatchStateBulk", async () => {
		assertProfileId(profileId);
		const fileIds = unique(body.ids);

		let finishedTitles = 0;
		if (body.watched) finishedTitles = await applyBulkWatchState(fileIds, profileId, dependencies);
		else await applyBulkUnwatchState(fileIds, profileId);

		invalidateProfileCaches(profileId, finishedTitles > 0 ? "full" : "bodies");

		return { updated: fileIds.length };
	});
}

/** `scope: "file"` resets only this file; `"title"` resets every file of its title (all versions, all episodes of a series). */
async function resetPlaybackProgress(fileId: string, profileId?: string, scope: WatchStateScope = "title"): Promise<{ success: true }> {
	return await runSafely(serviceContext, "resetPlaybackProgress", async () => {
		assertProfileId(profileId);
		const mediaFile = await playbackRepository.findMediaFileWithMetadata(fileId);
		if (scope === "title" && mediaFile?.metadataId) {
			await playbackRepository.deleteMetadataProgress(profileId, mediaFile.metadataId);
		} else {
			await playbackRepository.deleteProgress(profileId, fileId);
		}

		invalidateProfileCaches(profileId, "bodies");

		return { success: true };
	});
}

/**
 * Progress and smart play of one title, plus — when the caller names the
 * episode it is showing — the file of the episode that follows it. The
 * follow-up comes from the same load, so the playback view needs no second
 * read for its "next episode" suggestion.
 */
async function getPlaybackOverview(
	metadataId: string,
	profileId?: string,
	currentEpisode?: { id: string; seasonId: string },
): Promise<{ progress: ReturnType<typeof computePlaybackProgress>; smartPlay: SmartPlay; nextEpisode: SmartPlaySuggestion | null }> {
	return await runSafely(serviceContext, "getPlaybackOverview", async () => {
		const { data, policy, rules, order } = await loadTitlePlayback(metadataId, profileId);

		return computePlaybackOverview(data, {
			metadataId,
			specialsPolicy: policy,
			nextUpRules: rules,
			episodeOrder: order,
			currentEpisode,
		});
	});
}

async function getPlaybackProgress(metadataId: string, profileId?: string, query?: FieldsQuery, includes?: ReadonlySet<string>) {
	return await runSafely(serviceContext, "getPlaybackProgress", async () => {
		// The route prunes `fileProgress` unless included, so a passed set builds only the core; no set keeps the full read.
		const progress = await loadProgressState(metadataId, profileId, includes?.has("fileProgress") ?? true);

		return applyFields(progress, parseFields({ fields: query?.fields }));
	});
}

/** The episode fragment from one episode's status: only an in-progress episode carries a percent. */
export function episodeStateFromItem(item: PlaybackItemStatus | undefined): EpisodeState {
	if (item?.status !== "in_progress" || item.progress === null) {
		return { status: item?.status ?? "unwatched", progressPercent: null };
	}

	const progressPercent = item.progress.duration > 0 ? computeProgressPercent(item.progress.position, item.progress.duration) : null;

	return { status: item.status, progressPercent };
}

/** Whether two rows share the newest `updatedAt`, where the latest-wins pick depends on file scan order. */
export function sharesLatestUpdatedAt(rows: ReadonlyArray<{ updatedAt: Date }>): boolean {
	let latest = Number.NEGATIVE_INFINITY;
	let tied = false;
	for (const row of rows) {
		const time = row.updatedAt.getTime();
		if (time > latest) {
			latest = time;
			tied = false;
		} else if (time === latest) tied = true;
	}

	return tied;
}

/**
 * One episode's watch state from only its own files' progress rows — the
 * per-episode slice of {@link getPlaybackProgress} without loading the whole
 * title. A movie-typed title has no episode statuses, as in the whole-title
 * read, and an exact `updatedAt` tie for the newest row keeps the whole-title
 * read, whose file scan order decides that tie.
 */
async function getEpisodeState(episodeId: string, seasonId: string, profileId?: string): Promise<EpisodeState> {
	return await runSafely(serviceContext, "getEpisodeState", async () => {
		assertProfileId(profileId);
		const { season, rows } = await playbackRepository.findEpisodeProgressData(episodeId, seasonId, profileId);
		assertFound(season, "Season", seasonId);
		const metadataType = season.metadataType;
		assertFound(metadataType, "Metadata", season.metadataId);
		if (metadataType === "movie") return { status: "unwatched", progressPercent: null };

		if (sharesLatestUpdatedAt(rows)) {
			const progress = await loadProgressState(season.metadataId, profileId);

			return episodeStateFromItem(progress.episodes[episodeId]);
		}

		const items = rows.map((row) => ({
			mediaFileId: row.mediaFileId,
			position: row.position,
			duration: row.duration,
			completed: row.completed,
			updatedAt: row.updatedAt.toISOString(),
		}));

		return episodeStateFromItem(getPlaybackItemStatus(items));
	});
}

async function getContinueWatching(
	profileId?: string,
	limit = 12,
	query: LooseOptional<ContinueWatchingQuery> = {},
): Promise<{ data: ContinueWatchingRow[] }> {
	return await runSafely(serviceContext, "getContinueWatching", async () => {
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

async function getSmartPlay(metadataId: string, profileId?: string): Promise<SmartPlay> {
	return await runSafely(serviceContext, "getSmartPlay", async () => {
		const { data, policy, rules, order } = await loadTitlePlayback(metadataId, profileId);

		return computeSmartPlay(data, { metadataId, specialsPolicy: policy, nextUpRules: rules, episodeOrder: order });
	});
}

/** Batch watch state — one request for every card of a grid. Unknown ids read as unwatched. */
async function getWatchStatuses(metadataIds: string[], profileId?: string): Promise<{ statuses: WatchStatus[] }> {
	return await runSafely(serviceContext, "getWatchStatuses", async () => {
		assertProfileId(profileId);
		const ids = unique(metadataIds);
		assertBatchIds(ids);
		if (ids.length === 0) return { statuses: [] };

		const batch = await playbackRepository.findWatchStatusBatchData(ids, profileId);

		return { statuses: batch.map((row) => toWatchStatus(row.metadataId, watchStatusProgress(row))) };
	});
}

/** Batch smart play — one request for a whole grid of cards. */
async function getSmartPlayBatch(metadataIds: string[], profileId?: string): Promise<BatchSmartPlayResponse> {
	return await runSafely(serviceContext, "getSmartPlayBatch", async () => {
		assertProfileId(profileId);
		const ids = unique(trimAndFilter(metadataIds));
		assertBatchIds(ids);
		if (ids.length === 0) return { suggestions: [] };
		const [preferences, batch, allowed] = await Promise.all([
			profilePreferencesRepository.getSmartPlayPreferences({ profileId }),
			playbackRepository.findSmartPlayBatchData(ids, profileId).catch((error: unknown) => {
				serviceContext.logger.warn("Smart-play batch read failed — reporting no suggestion for those cards", {
					error: errorMessage(error),
				});

				return null;
			}),
			allowedMetadataIdsForProfile(profileId, ids),
		]);
		const suggestionByMetadataId = new Map<string, SmartPlaySuggestion | null>();
		for (const entry of batch ?? []) {
			// A title above the profile ceiling answers like a missing one, as on the single read.
			if (!(entry.data && allowed.has(entry.metadataId))) {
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
			})),
		};
	});
}

/**
 * Progress, watch state and smart-play reads. The only seams are the realtime
 * publisher and the transaction runner; data access uses the real repositories.
 */
export function createPlaybackProgressService(deps: PlaybackProgressDependencies = defaultDependencies) {
	return {
		updatePlaybackProgress: (
			fileId: string,
			body: UpdatePlaybackProgress,
			profileId?: string,
			playbackContext?: PlaybackCompletionContext,
		) => updatePlaybackProgress(fileId, body, profileId, playbackContext, deps),
		dismissContinueWatching,
		updateContinueWatchingState,
		setWatchStateBulk: (body: WatchStateBulkInput, profileId?: string) => setWatchStateBulk(body, profileId, deps),
		resetPlaybackProgress,
		getPlaybackOverview,
		getPlaybackProgress,
		getEpisodeState,
		getContinueWatching,
		setContinueWatchingPin,
		getSmartPlay,
		getWatchStatuses,
		getSmartPlayBatch,
	};
}

export const playbackProgressService = createPlaybackProgressService();
