import type {
	CursorQuery as CursorPaginationQuery,
	EpisodeFilters,
	EpisodeSorting,
	EpisodeWithRelations,
	FieldsConfig,
	FieldsQuery,
	Image,
	Page,
	PaginationQuery,
	SelectFields,
} from "@reelvault/sdk/common";

import type { EpisodeOrdering, SpecialsPolicy } from "@/config/playback-rules.config";
import { decodeListCursor, encodeListCursor, missingCursorRow } from "@/integrations/drizzle-orm/query/keyset/list-keyset.utils";
import { createPageResponse, parsePagination } from "@/integrations/drizzle-orm/query/pagination.utils";
import { includesField, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { imageProcessingService } from "@/modules/images/image-processing.service";
import { sidecarSyncService } from "@/modules/metadata-sidecars/sidecar-sync.service";
import { providerService } from "@/plugins/capabilities/provider.service";
import { type EpisodeReadOptions, episodesRepository, type ScopedEpisodeOrderRow } from "@/repositories/catalog/episodes.repository";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { seasonsRepository } from "@/repositories/catalog/seasons.repository";
import { imageRepository } from "@/repositories/images/images.repository";
import { IMAGE_WIRE_FIELDS, toWireImage } from "@/repositories/shared/wire-serialization.utils";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import type { ResourceActionContext } from "@/services/auth/permissions/resource-actions.service";
import { resolveMetadataLanguage } from "@/services/catalog/metadata/providers/library-metadata-language.resolver";
import { orderEpisodes, resolveEpisodeOrdering } from "@/services/playback/queue/episode-order.resolver";
import { isSpecialEpisode, listedEpisodes, resolveSpecialsPolicy } from "@/services/playback/smart-play/specials.policy";
import { contentRatingPolicyForProfile } from "@/services/users/ratings/content-rating.service";
import { assertFound, DomainError } from "@/utils/errors/domain.errors";
import { assertPaginationMode } from "@/utils/http/pagination.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { isNonEmptyString } from "@/utils/types/type.utils";

import { findFirstProviderResult, invalidateCatalogLists, mapProviderLinks, runBulkItems } from "./catalog.utils";
import { DictionaryReadService } from "./dictionary-crud.service";

/** True when an explicit `fields` projection names the media-files relation or its computed preferred file. */
function fieldsNameMediaFiles(fields: string | undefined): boolean {
	if (!fields) return false;
	const parsed = parseFields({ fields });

	return parsed.fields.length > 0 && (includesField(parsed, "mediaFiles") || includesField(parsed, "preferredMediaFileId"));
}

/**
 * The episodes route passes the include set it parsed: media files load only
 * when `mediaFiles` or `actions` was asked for (actions reads each file's
 * enabled flag) or when `fields` names them — otherwise the route would prune
 * a relation the repository just loaded. Internal callers pass no set and keep
 * the default fields-driven load.
 */
function mediaFilesGate(included: ReadonlySet<string> | undefined, fields: string | undefined): { includeMediaFiles: boolean } | undefined {
	if (included === undefined) return undefined;

	return { includeMediaFiles: included.has("mediaFiles") || included.has("actions") || fieldsNameMediaFiles(fields) };
}

async function episodeReadOptions(
	profileId: string | undefined,
	included: ReadonlySet<string> | undefined,
	fields: string | undefined,
): Promise<EpisodeReadOptions | undefined> {
	const mediaFiles = mediaFilesGate(included, fields);
	const contentRatingPolicy = await contentRatingPolicyForProfile(profileId);

	return contentRatingPolicy === undefined ? mediaFiles : { ...mediaFiles, contentRatingPolicy };
}

type EpisodeListQuery<F extends string> = PaginationQuery & CursorPaginationQuery & FieldsQuery<F> & EpisodeFilters & EpisodeSorting;

/** The effective-order read applies only to a single series' default ascending episode-number list. */
function isEffectiveProfileOrderList(query: EpisodeListQuery<string>): boolean {
	const hasSeriesScope = (query.seasonId?.length ?? 0) > 0 || (query.metadataId?.length ?? 0) > 0;
	if (!hasSeriesScope) return false;
	if (query.sortBy !== undefined && query.sortBy !== "episodeNumber") return false;

	return query.sortOrder !== "desc";
}

/** Season-zero policy orders specials as if they sat in season zero, without changing their stored season link. */
function applySeasonZero(row: ScopedEpisodeOrderRow): ScopedEpisodeOrderRow {
	if (!isSpecialEpisode(row)) return row;

	return { ...row, seasonNumber: 0 };
}

/** A cursor page keeps the id in the projection, as the catalog query contract promises. */
function withCursorIdField<F extends string>(fields: FieldsConfig<F>): FieldsConfig<F> {
	if (fields.fields.length === 0 || fields.fields.includes("id")) return fields;

	return { fields: [...fields.fields, "id"], relations: fields.relations, __original: fields.__original };
}

const NO_POLICIES: Readonly<Record<string, SpecialsPolicy>> = {};
const NO_ORDERS: Readonly<Record<string, EpisodeOrdering>> = {};

function orderProfileRows(rows: ScopedEpisodeOrderRow[], policy: SpecialsPolicy, ordering: EpisodeOrdering): ScopedEpisodeOrderRow[] {
	const listed = listedEpisodes(rows, policy);
	if (policy === "seasonZero")
		return orderEpisodes(
			listed.map((row) => applySeasonZero(row)),
			ordering,
		);
	// The rows arrive in aired order; airing and DVD keep it byte-for-byte, and season zero
	// is the only policy that changes the season number the comparator reads.
	if (ordering.mode === "airing" || ordering.mode === "dvd") return listed;

	return orderEpisodes(listed, ordering);
}

/**
 * The resolved order is the scoped SQL order itself only when no special is
 * filtered out (separate keeps them all) and the ordering keeps the aired
 * sequence (airing and DVD). Every other combination may reorder or drop
 * rows, so it keeps the full-load path below.
 */
function isSqlOrderPreserved(policy: SpecialsPolicy, ordering: EpisodeOrdering): boolean {
	if (policy !== "separate") return false;

	return ordering.mode === "airing" || ordering.mode === "dvd";
}

interface OrderedPageContext {
	pagination: ReturnType<typeof parsePagination>;
	includeMediaFiles: boolean | undefined;
}

async function cursorOrderedPage<F extends string>(
	ordered: readonly ScopedEpisodeOrderRow[],
	anchorId: string,
	fields: FieldsConfig<F>,
	context: OrderedPageContext,
): Promise<Page<SelectFields<EpisodeWithRelations, F>>> {
	const anchorIndex = ordered.findIndex((row) => row.id === anchorId);
	if (anchorIndex === -1) throw missingCursorRow();
	const start = anchorIndex + 1;
	const { pagination, includeMediaFiles } = context;
	const pageRows = ordered.slice(start, start + pagination.limit);
	const lastId = pageRows.at(-1)?.id;
	const hasMore = start + pagination.limit < ordered.length;
	const nextCursor = hasMore && lastId !== undefined ? encodeListCursor(lastId) : undefined;
	const data = await episodesRepository.projectEpisodePage(pageRows, {
		fields: withCursorIdField(fields),
		includeMediaFiles,
	});

	return {
		page: 1,
		limit: pagination.limit,
		total: ordered.length,
		totalPages: ordered.length > 0 ? Math.ceil(ordered.length / pagination.limit) : 0,
		data,
		hasMore: nextCursor !== undefined,
		...(nextCursor === undefined ? {} : { nextCursor }),
	};
}

async function offsetOrderedPage<F extends string>(
	ordered: readonly ScopedEpisodeOrderRow[],
	fields: FieldsConfig<F>,
	context: OrderedPageContext,
): Promise<Page<SelectFields<EpisodeWithRelations, F>>> {
	const { pagination, includeMediaFiles } = context;
	const pageRows = ordered.slice(pagination.offset, pagination.offset + pagination.limit);
	const lastId = pageRows.at(-1)?.id;
	const data = await episodesRepository.projectEpisodePage(pageRows, { fields, includeMediaFiles });
	const response = createPageResponse({ total: ordered.length, pagination, data });
	if (!response.hasMore || lastId === undefined) return response;

	return { ...response, nextCursor: encodeListCursor(lastId) };
}

/** A cursor page read straight from the scoped SQL order: the repository anchors and limits, this only shapes the page. */
async function pagedCursorPage<F extends string>(
	query: EpisodeListQuery<F>,
	options: EpisodeReadOptions | undefined,
	anchorId: string,
	fields: FieldsConfig<F>,
	context: OrderedPageContext,
): Promise<Page<SelectFields<EpisodeWithRelations, F>>> {
	const { pagination, includeMediaFiles } = context;
	const { rows, total, hasMore } = await episodesRepository.findScopedPage(query, { limit: pagination.limit, afterId: anchorId }, options);
	const lastId = rows.at(-1)?.id;
	const nextCursor = hasMore && lastId !== undefined ? encodeListCursor(lastId) : undefined;
	const data = await episodesRepository.projectEpisodePage(rows, {
		fields: withCursorIdField(fields),
		includeMediaFiles,
	});

	return {
		page: 1,
		limit: pagination.limit,
		total,
		totalPages: total > 0 ? Math.ceil(total / pagination.limit) : 0,
		data,
		hasMore: nextCursor !== undefined,
		...(nextCursor === undefined ? {} : { nextCursor }),
	};
}

/** An offset page read straight from the scoped SQL order, with the same cursor hand-off as the full-load slice. */
async function pagedOffsetPage<F extends string>(
	query: EpisodeListQuery<F>,
	options: EpisodeReadOptions | undefined,
	fields: FieldsConfig<F>,
	context: OrderedPageContext,
): Promise<Page<SelectFields<EpisodeWithRelations, F>>> {
	const { pagination, includeMediaFiles } = context;
	const { rows, total } = await episodesRepository.findScopedPage(query, { limit: pagination.limit, offset: pagination.offset }, options);
	const lastId = rows.at(-1)?.id;
	const data = await episodesRepository.projectEpisodePage(rows, { fields, includeMediaFiles });
	const response = createPageResponse({ total, pagination, data });
	if (!response.hasMore || lastId === undefined) return response;

	return { ...response, nextCursor: encodeListCursor(lastId) };
}

async function resolveProfileOrderedPage<F extends string>(
	query: EpisodeListQuery<F>,
	profileId: string | undefined,
	options: EpisodeReadOptions | undefined,
): Promise<Page<SelectFields<EpisodeWithRelations, F>>> {
	const pagination = parsePagination(query);
	const fields = parseFields({ fields: query.fields });
	const cursor = query.cursor;
	let anchorId: string | undefined;
	if (cursor !== undefined) {
		assertPaginationMode({ cursor, page: query.page });
		anchorId = decodeListCursor(cursor);
	}

	const preferencesPromise =
		profileId === undefined ? Promise.resolve() : profilePreferencesRepository.getSmartPlayPreferences({ profileId });
	// One joined row names the series the profile order resolves against; when
	// that order is the SQL order itself the page below stays a limited read.
	const [preferences, series] = await Promise.all([preferencesPromise, episodesRepository.findScopedSeriesContext(query, options)]);
	if (series === undefined) {
		if (anchorId !== undefined) throw missingCursorRow();
		return createPageResponse({ total: 0, pagination, data: [] });
	}

	const policy = resolveSpecialsPolicy(preferences?.policies ?? NO_POLICIES, series.metadataId);
	const ordering = resolveEpisodeOrdering(preferences?.episodeOrders ?? NO_ORDERS, series.metadataId, series.numberingMode);
	const context: OrderedPageContext = { pagination, includeMediaFiles: options?.includeMediaFiles };
	if (isSqlOrderPreserved(policy, ordering)) {
		if (anchorId !== undefined) return await pagedCursorPage(query, options, anchorId, fields, context);

		return await pagedOffsetPage(query, options, fields, context);
	}

	const rows = await episodesRepository.findScopedForOrdering(query, options);
	const ordered = orderProfileRows(rows, policy, ordering);
	if (anchorId !== undefined) return await cursorOrderedPage(ordered, anchorId, fields, context);

	return await offsetOrderedPage(ordered, fields, context);
}

class EpisodesService extends DictionaryReadService<EpisodeWithRelations, EpisodeFilters, EpisodeSorting, typeof episodesRepository> {
	constructor() {
		super("EpisodesService", "Episode", episodesRepository);
	}

	override async getAll<F extends string>(
		query?: EpisodeListQuery<F>,
		included?: ReadonlySet<string>,
		profileId?: string,
	): Promise<Page<SelectFields<EpisodeWithRelations, F>>> {
		return await runSafely(this, "getAll", async () => {
			const options = await episodeReadOptions(profileId, included, query?.fields);
			if (query === undefined || !isEffectiveProfileOrderList(query)) {
				return await episodesRepository.findPage(query, options);
			}

			return await resolveProfileOrderedPage(query, profileId, options);
		});
	}

	override async getById<F extends string>(
		id: string,
		query?: FieldsQuery<F>,
		_actionContext?: ResourceActionContext,
		included?: ReadonlySet<string>,
		profileId?: string,
	): Promise<SelectFields<EpisodeWithRelations, F>> {
		return await runSafely(this, "getById", async () => {
			const options = await episodeReadOptions(profileId, included, query?.fields);
			const item = await episodesRepository.findByIdForRead(id, query, options);
			assertFound(item, this.entityName, id);

			return item;
		});
	}

	async refresh(episodeId: string, options: { forceImage?: boolean } = {}) {
		return await runSafely(this, "refresh", async () => {
			const episode = await episodesRepository.findByPrimaryId({
				primaryId: episodeId,
				fields: parseFields({ fields: "id,seasonId,episodeNumber,title,overview,airDate,imageId" }),
			});
			assertFound(episode, "Episode", episodeId);

			const season = await seasonsRepository.findByPrimaryId({
				primaryId: episode.seasonId,
				fields: parseFields({ fields: "id,seasonNumber,metadataId" }),
			});
			assertFound(season, "Season", episode.seasonId);

			const metadata = await metadataRepository.findProviderDetails(season.metadataId);
			assertFound(metadata, "Metadata", season.metadataId);

			const providerLinks = mapProviderLinks(metadata.providers);
			if (providerLinks.length === 0) {
				throw new DomainError("not_found", "Metadata provider not found for series", { code: "metadata.provider_not_found" });
			}

			const seasonNum = season.seasonNumber;
			const episodeNum = episode.episodeNumber;

			// The library language, as the import and the title refresh use: a refresh must not swap the episode's language.
			const language = await resolveMetadataLanguage(season.metadataId);
			const providerEpisodes = await providerService.fetchEpisodeFromLinks(providerLinks, seasonNum, episodeNum, language);
			const match = findFirstProviderResult(providerEpisodes);

			if (match) {
				await episodesRepository.update({
					primaryId: episode.id,
					values: {
						title: isNonEmptyString(match.name) ? match.name : episode.title,
						overview: match.overview ?? episode.overview,
						airDate: match.airDate ?? episode.airDate,
					},
				});

				if (match.thumbnailPath && (options.forceImage || !episode.imageId)) {
					await imageProcessingService.processEpisode({
						metadataId: season.metadataId,
						episodeId: episode.id,
						imagesUrl: match.thumbnailPath,
						force: options.forceImage,
					});
				}
			}

			invalidateCatalogLists();

			// Episode fields changed — rewrite the series/episode sidecar documents.
			sidecarSyncService.scheduleSync(season.metadataId);

			return await this.getById(episodeId);
		});
	}

	/**
	 * The episode's artwork as the include fragment answers it: one thumbnail
	 * entry, empty when none is set. Callers that already read the episode pass
	 * its `imageId` (null included) and no second read happens; without it the
	 * row is read here, which is what a `fields` projection that dropped
	 * `imageId` needs.
	 */
	async getImages(episodeId: string, knownImageId?: string | null): Promise<Array<{ imageType: string; data: Image | null }>> {
		return await runSafely(this, "getImages", async () => {
			let imageId = knownImageId;
			if (imageId === undefined) {
				const episode = await episodesRepository.findByPrimaryId({
					primaryId: episodeId,
					fields: parseFields({ fields: "id,imageId" }),
				});
				assertFound(episode, "Episode", episodeId);
				imageId = episode.imageId;
			}
			if (imageId === null) return [];

			const image = await imageRepository.findById({
				primaryId: imageId,
				fields: parseFields({
					fields: IMAGE_WIRE_FIELDS,
				}),
			});

			let data: Image | null = null;
			if (image) {
				data = toWireImage(image);
			}

			return [{ imageType: "thumbnail", data }];
		});
	}

	/** The artwork of many episodes at once: one image read for the whole page, keyed by episode id. */
	async getImagesMany(episodeIds: readonly string[]): Promise<Map<string, Array<{ imageType: string; data: Image | null }>>> {
		const artwork = new Map<string, Array<{ imageType: string; data: Image | null }>>();
		if (episodeIds.length === 0) return artwork;

		const episodes = await episodesRepository.findByIds({ ids: [...new Set(episodeIds)], fields: parseFields({ fields: "id,imageId" }) });
		const images = await imageRepository.findManyByIds(episodes.flatMap((episode) => (episode.imageId === null ? [] : [episode.imageId])));
		const byId = new Map(images.map((image) => [image.id, image]));

		for (const episode of episodes) {
			if (episode.imageId === null) {
				artwork.set(episode.id, []);
				continue;
			}

			const image = byId.get(episode.imageId);
			let data: Image | null = null;
			if (image) {
				data = toWireImage(image);
			}

			artwork.set(episode.id, [{ imageType: "thumbnail", data }]);
		}

		return artwork;
	}

	async refreshImage(episodeId: string) {
		return await this.refresh(episodeId, { forceImage: true });
	}

	/** Refreshes the listed episodes one after another, so provider calls stay sequential; each id reports its own outcome. */
	async refreshMany(episodeIds: string[]) {
		return await runSafely(
			this,
			"refreshMany",
			async () => await runBulkItems(episodeIds, (episodeId) => this.refresh(episodeId), "episode.refresh_failed"),
		);
	}
}

export const episodesService = new EpisodesService();
