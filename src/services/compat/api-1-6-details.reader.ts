import type { ApiKeyScope, MetadataPlaybackProgress, PlaybackItemStatus, SmartPlaySuggestion } from "@reelvault/sdk/common";

import { DEFAULT_NEXT_UP_RULES, type EpisodeOrdering, type NextUpRules, type SpecialsPolicy } from "@/config/playback-rules.config";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import type { SmartPlay } from "@/modules/streaming/streaming.types";
import { collectionRepository } from "@/repositories/catalog/collections/collections.repository";
import type { LocalMetadataCard } from "@/repositories/catalog/metadata.types";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { playbackRepository } from "@/repositories/playback/playback.repository";
import { playlistItemsRepository } from "@/repositories/playlists/playlist-items.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { userRatingsRepository } from "@/repositories/users/user-ratings.repository";
import {
	type ActionPolicyBlocks,
	metadataActions,
	type ResourceActionContext,
	toResourceActionContext,
	withActions,
} from "@/services/auth/permissions/resource-actions.service";
import type { ResolvedSession } from "@/services/auth/sessions/session-resolver.service";
import { metadataLog } from "@/services/catalog/metadata/metadata.logger";
import { computePlaybackProgress, computeSmartPlay } from "@/services/playback/progress/playback-progress.aggregator";
import { orderEpisodes, resolveEpisodeOrdering } from "@/services/playback/queue/episode-order.resolver";
import { countSpecials, listedEpisodes, resolveSpecialsPolicy } from "@/services/playback/smart-play/specials.policy";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";
import { type ResolvedProfilePolicy, resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { isRatingAllowed, toContentRatingPolicyFilter } from "@/services/users/ratings/content-rating.service";
import { groupBy } from "@/utils/array/array.utils";
import { assertFound } from "@/utils/errors/domain.errors";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { isRecord } from "@/utils/types/type.utils";

import type {
	Api16ActionDecision,
	Api16CollectionWithRelations,
	Api16DetailsViewQuery,
	Api16DetailsViewRead,
	Api16DetailsViewResponse,
	Api16DetailsViewSection,
	Api16DetailsViewUserState,
	Api16MetadataPlaybackProgress,
	Api16MetadataWithRelation,
	Api16ResourceActions,
	Api16SeasonWithEpisodes,
} from "./api-1-6-details.schema";

/** Bounded related-title read for the opt-in `similar` section. */
const DETAILS_SIMILAR_LIMIT = 12;

export interface DetailsViewCaller {
	profileId: string | undefined;
	userId: string | undefined;
	actionContext: ResourceActionContext;
}

/**
 * The caller's facts for the details view, read off the `/me` answer the same way the title route derived them from
 * the resolved session: the profile and user ids, and the action context (role, profile presence, live capabilities).
 */
export function detailsViewCallerFromMe(
	meBody: Record<string, unknown>,
	policy?: ActionPolicyBlocks,
	apiKeyScope?: ApiKeyScope,
): DetailsViewCaller {
	const profile = isRecord(meBody.profile) ? meBody.profile : undefined;
	const profileId = profile !== undefined && typeof profile.id === "string" ? profile.id : undefined;
	const user = isRecord(meBody.user) ? meBody.user : undefined;
	const userId = user !== undefined && typeof user.id === "string" ? user.id : undefined;

	return detailsViewCaller(user, userId, profileId, policy, apiKeyScope);
}

/**
 * The same caller facts read off the already-resolved verdict instead of a `/me` round trip:
 * `peekResolvedSession` returns the very user/profile objects the `/me` handler serializes
 * (the derive resolved them), so ids and role match `detailsViewCallerFromMe` exactly. What this skips
 * never fed the caller facts — `getMe`'s serialization and response validation — so a `/me`-only
 * failure no longer short-circuits the details view (the one disclosed divergence of this fast
 * path). The profile policy both paths feed in is resolved the same way execution resolves it.
 */
export function detailsViewCallerFromResolvedSession(resolved: ResolvedSession, policy?: ActionPolicyBlocks): DetailsViewCaller {
	return detailsViewCaller(resolved.user ?? undefined, resolved.user?.id, resolved.profile?.id, policy, resolved.apiKey?.scope);
}

function detailsViewCaller(
	user: { role?: unknown } | undefined,
	userId: string | undefined,
	profileId: string | undefined,
	policy?: ActionPolicyBlocks,
	apiKeyScope?: ApiKeyScope,
): DetailsViewCaller {
	const actionContext = toResourceActionContext(
		user === undefined ? undefined : { role: user.role === "admin" ? ("admin" as const) : ("user" as const) },
		profileId === undefined ? undefined : { id: profileId },
		serverCapabilitiesService.get(),
		policy,
		apiKeyScope,
	);

	return { profileId, userId, actionContext };
}

interface DetailsReadSelection {
	metadataId: string;
	profileId: string | undefined;
	isTv: boolean;
	wantUserState: boolean;
	wantSmartPlay: boolean;
	wantFiles: boolean;
	wantSeasons: boolean;
}

/** Whether the title sits on the profile's system default list. */
async function isInDefaultList(profileId: string, metadataId: string): Promise<boolean> {
	const ids = await playlistItemsRepository.findDefaultListIds(profileId, [metadataId]);

	return ids.has(metadataId);
}

/** All aggregate reads that back the details view, skipped when their section is not requested. */
async function loadDetailsReads(selection: DetailsReadSelection) {
	const { metadataId, profileId, isTv, wantUserState, wantSmartPlay, wantFiles } = selection;

	let policies: Record<string, SpecialsPolicy> = {};
	let rules: NextUpRules = DEFAULT_NEXT_UP_RULES;
	let episodeOrders: Record<string, EpisodeOrdering> = {};
	if (profileId) {
		({ policies, rules, episodeOrders } = await profilePreferencesRepository.getSmartPlayPreferences({ profileId }));
	}

	// One bundle statement carries the seasons, episodes, root media files, progress
	// rows and watched flag. It runs only when a section (or the always-present
	// `specialsCount` of a series) needs one of them; the per-section gates below
	// then reproduce exactly which parts the historical separate reads returned.
	const needsBundle = wantFiles || wantUserState || wantSmartPlay || isTv;
	const bundlePromise = needsBundle ? playbackRepository.findMetadataDetailsData(metadataId, profileId) : Promise.resolve(null);

	let inDefaultListPromise: Promise<boolean> = Promise.resolve(false);
	if (profileId && wantUserState) {
		inDefaultListPromise = isInDefaultList(profileId, metadataId);
	}

	const [bundle, inDefaultList, ratingRecord] = await Promise.all([
		bundlePromise,
		inDefaultListPromise,
		profileId && wantUserState ? userRatingsRepository.findByProfileAndMetadata(profileId, metadataId) : Promise.resolve(null),
	]);

	const gated = gateBundleReads(bundle, selection);

	return { ...gated, inDefaultList, ratingRecord, policies, rules, episodeOrders };
}

type DetailsBundle = Awaited<ReturnType<typeof playbackRepository.findMetadataDetailsData>>;

/** The bundle parts each section gate admits, exactly as the historical separate reads returned them. */
function gateBundleReads(bundle: DetailsBundle | null, selection: DetailsReadSelection) {
	const { profileId, isTv, wantUserState, wantSmartPlay, wantFiles, wantSeasons } = selection;

	return {
		seasons: isTv && wantSeasons ? (bundle?.seasons ?? []) : [],
		// The episodes feed `specialsCount`, a mandatory section, so a series always reads them.
		episodes: isTv ? (bundle?.episodes ?? []) : [],
		mediaFiles: wantFiles ? (bundle?.mediaFiles ?? []) : [],
		progressRows: profileId && (wantUserState || wantSmartPlay) ? (bundle?.progressRows ?? []) : [],
		isWatchedRecord: profileId && wantUserState ? (bundle?.isWatched ?? false) : false,
	};
}

type DetailsReads = Awaited<ReturnType<typeof loadDetailsReads>>;

/** The frozen 1.6 suggestion shape omits the 1.7 resume target. */
function toApi16SmartPlaySuggestion(suggestion: SmartPlaySuggestion): Omit<SmartPlaySuggestion, "resumePositionSeconds"> {
	const { resumePositionSeconds: _resume, ...legacy } = suggestion;

	return legacy;
}

/** The frozen 1.6 status shape omits the 1.7 resume target. */
function toApi16PlaybackStatus(status: PlaybackItemStatus): Omit<PlaybackItemStatus, "resumePositionSeconds"> {
	const { resumePositionSeconds: _resume, ...legacy } = status;

	return legacy;
}

function toApi16StatusRecord(
	record: Readonly<Record<string, PlaybackItemStatus>>,
): Record<string, Omit<PlaybackItemStatus, "resumePositionSeconds">> {
	const legacy: Record<string, Omit<PlaybackItemStatus, "resumePositionSeconds">> = {};
	for (const [id, status] of Object.entries(record)) legacy[id] = toApi16PlaybackStatus(status);

	return legacy;
}

/** The frozen 1.6 progress payload drops the 1.7 resume target from the aggregate and its nested statuses. */
function toApi16PlaybackProgress(progress: MetadataPlaybackProgress): Api16MetadataPlaybackProgress {
	const { resumePositionSeconds: _resume, ...rest } = progress;

	return {
		...rest,
		fileProgress: toApi16StatusRecord(rest.fileProgress),
		episodes: toApi16StatusRecord(rest.episodes),
	};
}

/** Grouping and playback derivation shared by the `seasons`, `userState` and `smartPlay` sections. */
function deriveDetailsProgress(
	metadata: LocalMetadataCard,
	reads: DetailsReads,
	profileId: string | undefined,
	wantUserState: boolean,
	wantSmartPlay: boolean,
) {
	const specialsPolicy = resolveSpecialsPolicy(reads.policies, metadata.id);
	const episodeOrder = resolveEpisodeOrdering(reads.episodeOrders, metadata.id, metadata.numberingMode);
	const mediaFilesByEpisodeId = groupBy(reads.mediaFiles, (file) => file.episodeId);
	const enrichedEpisodes = listedEpisodes(reads.episodes, specialsPolicy).map((episode) => ({
		...episode,
		mediaFiles: mediaFilesByEpisodeId.get(episode.id) ?? [],
	}));

	// `episodes` is empty for non-TV metadata, so no extra guard here.
	const episodesBySeason = groupBy(enrichedEpisodes, (episode) => episode.seasonId);
	const seasons: Api16SeasonWithEpisodes[] = reads.seasons.map((season) => ({
		...season,
		createdAt: season.createdAt.toISOString(),
		updatedAt: season.updatedAt.toISOString(),
		episodes: orderEpisodes(episodesBySeason.get(season.id) ?? [], episodeOrder).map((episode) => ({
			...episode,
			createdAt: episode.createdAt.toISOString(),
			updatedAt: episode.updatedAt.toISOString(),
			mediaFiles: episode.mediaFiles.map((file) => ({
				...file,
				createdAt: file.createdAt.toISOString(),
				updatedAt: file.updatedAt.toISOString(),
			})),
		})),
	}));

	let progress: Api16MetadataPlaybackProgress | null = null;
	if (profileId && wantUserState) {
		progress = toApi16PlaybackProgress(
			computePlaybackProgress({
				metadata,
				mediaFiles: reads.mediaFiles,
				progressRows: reads.progressRows,
				episodes: reads.episodes,
			}),
		);
	}

	let smartPlay: SmartPlay | null = null;
	if (profileId && wantSmartPlay) {
		const computed = computeSmartPlay(
			{
				metadata,
				mediaFiles: reads.mediaFiles,
				progressRows: reads.progressRows,
				seasons: reads.seasons,
				episodes: reads.episodes,
			},
			{ metadataId: metadata.id, specialsPolicy, nextUpRules: reads.rules, episodeOrder },
		);
		smartPlay = {
			suggestion: computed.suggestion ? toApi16SmartPlaySuggestion(computed.suggestion) : null,
			specialsCount: computed.specialsCount,
		};
	}

	return { seasons, progress, smartPlay };
}

type SimilarRows = Api16MetadataWithRelation[];
interface RelatedSections {
	similar?: SimilarRows;
	collection?: Api16CollectionWithRelations | null;
}

/** `similar` and `collection` are opt-in reads; neither runs for the default view. */
async function loadRelatedSections(
	metadata: LocalMetadataCard,
	fields: string | undefined,
	wants: (section: Api16DetailsViewSection) => boolean,
	policy: ResolvedProfilePolicy,
): Promise<RelatedSections> {
	const related: RelatedSections = {};
	if (wants("similar")) {
		// The ceiling filters the ranked window before the page limit, so blocked
		// titles cannot shorten the section, and `fields` cannot hide the ceiling.
		const page = await metadataRepository.findSimilarPage(
			metadata.id,
			{ limit: DETAILS_SIMILAR_LIMIT },
			metadata,
			toContentRatingPolicyFilter(policy),
		);
		const projection = parseFields({ fields });
		related.similar = page.data.map((row) => applyFields(withoutFolderPath(row), projection));
	}
	if (wants("collection") && metadata.collections[0]) {
		related.collection = (await collectionRepository.findByIdForRead(metadata.collections[0].id)) ?? null;
	}

	return related;
}

interface AssembleDetailsInput {
	metadata: LocalMetadataCard;
	reads: DetailsReads;
	derived: ReturnType<typeof deriveDetailsProgress>;
	related: RelatedSections;
	actionContext: ResourceActionContext | undefined;
	fields: ReturnType<typeof parseFields>;
	wants: (section: Api16DetailsViewSection) => boolean;
	wantFiles: boolean;
}

/** The frozen 1.6 metadata row predates the 1.7 folder-first ordering column; an internal column never reaches a 1.6 client. */
function withoutFolderPath<T extends object>(row: T): T {
	const legacy = { ...row };
	Reflect.deleteProperty(legacy, "folderPath");

	return legacy;
}

/** Assembles the response in the historical key order so the default body stays byte-identical. */
function assembleDetailsView(input: AssembleDetailsInput): Api16DetailsViewRead {
	const { metadata, reads, derived, related, actionContext, fields, wants, wantFiles } = input;

	const view: Api16DetailsViewRead = {
		metadata: applyFields(withoutFolderPath(metadata), fields),
		mediaFiles: reads.mediaFiles.map((file) => ({
			...file,
			createdAt: file.createdAt.toISOString(),
			updatedAt: file.updatedAt.toISOString(),
		})),
		seasons: derived.seasons,
		userState: {
			inDefaultList: reads.inDefaultList,
			rating: reads.ratingRecord?.rating ?? null,
			isWatched: reads.isWatchedRecord,
			progress: derived.progress,
		},
		smartPlay: derived.smartPlay?.suggestion ?? null,
		specialsCount: countSpecials(reads.episodes),
	};
	if (related.similar) view.similar = related.similar;
	if (wants("collection")) view.collection = related.collection ?? null;
	for (const section of ["mediaFiles", "seasons", "userState", "smartPlay"] as const) {
		if (!wants(section)) Reflect.deleteProperty(view, section);
	}

	return withActions(view, actionContext && metadataActions({ ...actionContext, mediaFiles: wantFiles ? reads.mediaFiles : [] }));
}

export async function readLegacyDetailsView(
	metadataId: string,
	profileId?: string,
	actionContext?: ResourceActionContext,
	query?: Api16DetailsViewQuery,
): Promise<Api16DetailsViewRead> {
	return await runSafely(metadataLog, "getDetailsView", async () => {
		const metadata = await metadataRepository.findByIdForRead(metadataId);
		assertFound(metadata, "Metadata", metadataId);
		const policy = await resolveProfilePolicy(profileId);
		// An excluded title is indistinguishable from a missing one: `fields`
		// cannot name it into existence and a wider page limit cannot reach it.
		assertFound(isRatingAllowed(metadata.contentRating, policy) ? metadata : null, "Metadata", metadataId);

		// Without `include`, only the four historical sections are served: `similar`
		// and `collection` are opt-in reads and never run on the default path.
		const included = new Set<Api16DetailsViewSection>(query?.include ?? ["mediaFiles", "seasons", "smartPlay", "userState"]);
		const wants = (section: Api16DetailsViewSection): boolean => included.has(section);
		const wantUserState = wants("userState");
		const wantSmartPlay = wants("smartPlay");
		// Seasons carry episode media files, so a season read also needs the file rows.
		// Actions are computed from the files even when the section is omitted:
		// `play`/`download` must not report "no files" for a playable title.
		const wantFiles = actionContext !== undefined || wants("mediaFiles") || wants("seasons") || wantUserState || wantSmartPlay;
		const wantSeasons = wants("seasons") || wants("smartPlay");
		const fields = parseFields({ fields: query?.fields });

		const reads = await loadDetailsReads({
			metadataId,
			profileId,
			isTv: metadata.type === "tv_show",
			wantUserState,
			wantSmartPlay,
			wantFiles,
			wantSeasons,
		});
		const derived = deriveDetailsProgress(metadata, reads, profileId, wantUserState, wantSmartPlay);
		const related = await loadRelatedSections(metadata, query?.fields, wants, policy);

		return assembleDetailsView({
			metadata,
			reads,
			derived,
			related,
			actionContext,
			fields,
			wants,
			wantFiles,
		});
	});
}

function legacyActionParams(value: unknown): Record<string, string | number> | undefined {
	if (!isRecord(value)) return undefined;
	const params: Record<string, string | number> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry === "string" || typeof entry === "number") params[key] = entry;
	}

	return Object.keys(params).length === 0 ? undefined : params;
}

function legacyActionDecision(value: unknown): Api16ActionDecision | undefined {
	if (!isRecord(value)) return undefined;
	if (value.allowed === true) return { allowed: true };
	if (typeof value.code !== "string") return undefined;
	const params = legacyActionParams(value.params);

	return { allowed: false, reason: value.code, ...(params === undefined ? {} : { params }) };
}

function legacyResourceActions(value: unknown): Api16ResourceActions | undefined {
	if (!isRecord(value)) return undefined;
	const actions: Record<string, Api16ActionDecision> = {};
	for (const [name, decision] of Object.entries(value)) {
		const mapped = legacyActionDecision(decision);
		if (mapped !== undefined) actions[name] = mapped;
	}

	return actions;
}

type Api16DetailsEpisode = Api16SeasonWithEpisodes["episodes"][number];

/** The frozen 1.6 episode row omits the 1.7 preferred-file field. */
function withoutPreferredMediaFile(episode: Api16DetailsEpisode & { preferredMediaFileId?: unknown }): Api16DetailsEpisode {
	const { preferredMediaFileId: _preferred, ...legacy } = episode;

	return legacy;
}

/** Maps the 1.7 details bundle onto the 1.6 wire names — `inWatchlist` for the default list and `reason` for refused actions. */
export function toApi16DetailsView(view: Api16DetailsViewRead): Api16DetailsViewResponse {
	const state: Api16DetailsViewRead["userState"] | undefined = "userState" in view ? view.userState : undefined;
	const userState: Api16DetailsViewUserState | undefined =
		state === undefined
			? undefined
			: { rating: state.rating, isWatched: state.isWatched, progress: state.progress, inWatchlist: state.inDefaultList };
	const mappedActions = view.actions === undefined ? undefined : legacyResourceActions(view.actions);
	let seasons: Api16DetailsViewResponse["seasons"];
	if ("seasons" in view) {
		seasons = view.seasons.map((season) => ({
			...season,
			episodes: season.episodes.map((episode) => withoutPreferredMediaFile(episode)),
		}));
	}

	return {
		metadata: view.metadata,
		...("mediaFiles" in view ? { mediaFiles: view.mediaFiles } : {}),
		...(seasons === undefined ? {} : { seasons }),
		...(userState === undefined ? {} : { userState }),
		...("smartPlay" in view ? { smartPlay: view.smartPlay } : {}),
		specialsCount: view.specialsCount,
		...(view.similar === undefined ? {} : { similar: view.similar }),
		...(view.collection === undefined ? {} : { collection: view.collection }),
		...(mappedActions === undefined ? {} : { actions: mappedActions }),
	};
}

/** The compat route's entry point: the 1.6 read assembled from current services, in the 1.6 wire names. */
export async function getApi16DetailsView(
	metadataId: string,
	profileId?: string,
	actionContext?: ResourceActionContext,
	query?: Api16DetailsViewQuery,
): Promise<Api16DetailsViewResponse> {
	return toApi16DetailsView(await readLegacyDetailsView(metadataId, profileId, actionContext, query));
}
