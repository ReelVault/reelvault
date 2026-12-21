import type { FieldsConfig } from "@reelvault/sdk/common";
import { eq, inArray, type SQL, sql } from "drizzle-orm";

import { MINUTE } from "@/config/server/server.constants";
import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { buildContentRatingPolicyFilter, type ContentRatingPolicyFilter } from "@/repositories/catalog/metadata-filters.utils";
import type { LocalMetadataCard } from "@/repositories/catalog/metadata-relations/relations.types";
import { findCrewRoleWeights } from "@/repositories/users/discover/recommendation-census.reader";
import { pluckValidIds, toMap } from "@/utils/array/array.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { isNotNullish } from "@/utils/types/type.utils";

/**
 * The "more like this" scoring pass depends only on the source title's traits,
 * but a viewer's rating ceiling filters the ranked page before it is paged, so
 * the cache key carries that ceiling: profiles sharing a ceiling share one
 * cached ranked window and slice their page from it. The TTL outlives the
 * client's 60 s max-age; a generation prefix makes every catalog write an
 * atomic invalidation, including a load that raced the write.
 */
const SIMILAR_IDS_TTL_MS = 10 * MINUTE;
/** A cached id is a UUID string plus its array slot; the rest covers the page object. */
const SIMILAR_ID_BYTES = 96;
const SIMILAR_PAGE_OVERHEAD_BYTES = 256;
/** Ranked ids cached per title and ceiling. At ~96 B per id a full window weighs ~49 KiB, inside the RAM-scaled budgets below; pages ending past it rank in SQL. */
const SIMILAR_IDS_WINDOW = 512;

export function weighSimilarIds(page: { ids: string[]; total: number }): number {
	return page.ids.length * SIMILAR_ID_BYTES + SIMILAR_PAGE_OVERHEAD_BYTES;
}

export function similarIdsCacheBudgets(resources: Pick<SystemResourcesService, "getRamScaled">): { maxWeight: number; maxSize: number } {
	return {
		// 2 MiB per GiB: 4 MiB at 2 GiB, 16 MiB at 8 GiB, 32 MiB at 32 GiB.
		maxWeight: resources.getRamScaled(2 * MIB, 4 * MIB, 32 * MIB),
		maxSize: resources.getRamScaled(128, 512, 2048),
	};
}

export interface SimilarIdsCacheOptions {
	readonly resources?: Pick<SystemResourcesService, "getRamScaled">;
	readonly maxWeight?: number;
	readonly maxSize?: number;
}

export function createSimilarIdsCache(options: SimilarIdsCacheOptions = {}): MemoryCache<{ ids: string[]; total: number }> {
	const budgets = similarIdsCacheBudgets(options.resources ?? systemResourcesService);

	return new MemoryCache<{ ids: string[]; total: number }>({
		ttlMs: SIMILAR_IDS_TTL_MS,
		maxSize: options.maxSize ?? budgets.maxSize,
		maxWeight: options.maxWeight ?? budgets.maxWeight,
		weigh: weighSimilarIds,
		name: "metadata.similarIds",
	});
}

const similarIdsCache = createSimilarIdsCache();

let similarGeneration = 0;

/** Drops the ranked id pages — call on metadata writes so similar lists refresh. */
export function clearSimilarIdsCache(): void {
	similarGeneration++;
	similarIdsCache.clear();
}

export type MetadataContentType = "movie" | "tv_show";

/**
 * A caller-supplied source must be the full, DB-fabricated card for the
 * metadataId it is passed with — no projection, no synthetic traits —
 * because a miss publishes it into the shared window under that id.
 */
export interface MoreLikeThisSource {
	type?: MetadataContentType | null | undefined;
	collections?: Array<{ id: string }> | undefined;
	genres?: Array<{ id: string }> | undefined;
	keywords?: Array<{ id: string }> | undefined;
	crew?: Array<{ job?: string | null | undefined; data?: { id?: string | null | undefined } | null | undefined }> | undefined;
	cast?:
		| Array<{
				role?: string | null | undefined;
				sortOrder?: number | null | undefined;
				data?: { id?: string | null | undefined } | null | undefined;
		  }>
		| undefined;
}

export interface MoreLikeThisHost {
	logger: { warn(message: string, context?: Record<string, unknown>): void };
	findMany<F extends string>(params: {
		where?: SQL | undefined;
		fields?: FieldsConfig<F> | undefined;
		tx?: DatabaseTransaction | undefined;
	}): Promise<Array<LocalMetadataCard<F>>>;
}

type MoreLikeThisClient = ReturnType<typeof databaseFactory.getClient>;

/**
 * Raw SQL is deliberate here: the trait UNION ALL, the score CTE and the
 * window total must stay in one statement to preserve the ranked-page plan.
 * Every table and column is interpolated from `schema`, so a rename fails at
 * compile time instead of drifting into a string literal.
 *
 * Loads the source title row, its existence and its shared traits in one
 * statement: the `meta` arm doubles as the 404 probe. Crew rows are narrowed
 * to the jobs the scorer weights — a rich title can carry a thousand crew rows
 * while only a handful have a score. SQLite is single-threaded, so fewer
 * statements and fewer rows per request directly raise throughput.
 */
function loadSourceTraits(
	client: MoreLikeThisClient,
	metadataId: string,
	roleWeights: ReadonlyMap<string, number>,
): MoreLikeThisSource | undefined {
	const jobs = [...roleWeights.keys()];
	const traitRows = client.all<{ kind: string; id: string | null; extra: string | null; sortOrder: number | null }>(sql`
		SELECT 'meta' AS kind, NULL AS id, ${schema.metadata.type} AS extra, NULL AS sortOrder
		FROM ${schema.metadata} WHERE ${eq(schema.metadata.id, metadataId)}
		UNION ALL
		SELECT 'collection' AS kind, ${schema.metadataCollections.collectionId} AS id, NULL AS extra, NULL AS sortOrder
		FROM ${schema.metadataCollections} WHERE ${schema.metadataCollections.metadataId} = ${metadataId}
		UNION ALL
		SELECT 'genre', ${schema.metadataGenres.genreId}, NULL, NULL
		FROM ${schema.metadataGenres} WHERE ${schema.metadataGenres.metadataId} = ${metadataId}
		UNION ALL
		SELECT 'keyword', ${schema.metadataKeywords.keywordId}, NULL, NULL
		FROM ${schema.metadataKeywords} WHERE ${schema.metadataKeywords.metadataId} = ${metadataId}
		UNION ALL
		SELECT 'cast', ${schema.metadataCast.personId}, ${schema.metadataCast.role}, ${schema.metadataCast.sortOrder}
		FROM ${schema.metadataCast} WHERE ${schema.metadataCast.metadataId} = ${metadataId}
		UNION ALL
		SELECT 'crew', ${schema.metadataCrew.personId}, ${schema.metadataCrew.job}, NULL
		FROM ${schema.metadataCrew}
		WHERE ${schema.metadataCrew.metadataId} = ${metadataId} AND ${jobs.length > 0 ? inArray(schema.metadataCrew.job, jobs) : sql`0`}
	`);

	let type: MoreLikeThisSource["type"];
	for (const row of traitRows) {
		if (row.kind === "meta") type = row.extra === "movie" || row.extra === "tv_show" ? row.extra : null;
	}
	if (type === undefined) return undefined;

	const collections: Array<{ id: string }> = [];
	const genres: Array<{ id: string }> = [];
	const keywords: Array<{ id: string }> = [];
	const crew: NonNullable<MoreLikeThisSource["crew"]> = [];
	const cast: NonNullable<MoreLikeThisSource["cast"]> = [];
	for (const row of traitRows) {
		if (!row.id) continue;

		switch (row.kind) {
			case "meta":
				break;
			case "collection":
				collections.push({ id: row.id });
				break;
			case "genre":
				genres.push({ id: row.id });
				break;
			case "keyword":
				keywords.push({ id: row.id });
				break;
			case "crew":
				crew.push({ job: row.extra, data: { id: row.id } });
				break;
			default:
				cast.push({ role: row.extra, sortOrder: row.sortOrder, data: { id: row.id } });
		}
	}

	return { type, collections, genres, keywords, crew, cast };
}

/** Source traits for the ranked list, also used as the route's 404 probe. */
export function findSimilarSource(metadataId: string, tx?: DatabaseTransaction): MoreLikeThisSource | undefined {
	const client = databaseFactory.getClient({ tx });

	return loadSourceTraits(client, metadataId, findCrewRoleWeights(tx));
}

interface SimilarityTraits {
	collectionIds: string[];
	genreIds: string[];
	keywordIds: string[];
	/** People credited on the source in an informative crew job. */
	creditPersonIds: string[];
	/** Informative crew job -> weight (`findCrewRoleWeights`). */
	roleWeights: ReadonlyMap<string, number>;
	topCast: string[];
}

/** Bonus for a shared crew member, scaled by the job's weight: a director adds about 74, a composer about 62. */
const CREDIT_BONUS = 80;

/**
 * One row per matching trait. Collection and credit rows are one per title
 * because their score is a bonus, not a count; genre, keyword and cast rows keep
 * one row per match because those scores multiply by the match count.
 */
function buildTraitUnion(traits: SimilarityTraits): SQL | undefined {
	const parts: SQL[] = [];

	if (traits.collectionIds.length > 0) {
		parts.push(
			sql`SELECT DISTINCT ${schema.metadataCollections.metadataId} AS metadata_id, 'collection' AS kind, -100 AS weight FROM ${schema.metadataCollections} WHERE ${inArray(schema.metadataCollections.collectionId, traits.collectionIds)}`,
		);
	}
	if (traits.genreIds.length > 0) {
		parts.push(
			sql`SELECT ${schema.metadataGenres.metadataId} AS metadata_id, 'genre' AS kind, 30 AS weight FROM ${schema.metadataGenres} WHERE ${inArray(schema.metadataGenres.genreId, traits.genreIds)}`,
		);
	}
	if (traits.keywordIds.length > 0) {
		parts.push(
			sql`SELECT ${schema.metadataKeywords.metadataId} AS metadata_id, 'keyword' AS kind, 12 AS weight FROM ${schema.metadataKeywords} WHERE ${inArray(schema.metadataKeywords.keywordId, traits.keywordIds)}`,
		);
	}
	if (traits.creditPersonIds.length > 0 && traits.roleWeights.size > 0) {
		// Job names are provider data in any language; the weight comes from the catalog census.
		const rolesJson = JSON.stringify(Object.fromEntries(traits.roleWeights));
		parts.push(
			sql`SELECT ${schema.metadataCrew.metadataId} AS metadata_id, 'credit' AS kind, MAX(${CREDIT_BONUS} * roles.value) AS weight FROM ${schema.metadataCrew} INNER JOIN json_each(${rolesJson}) AS roles ON roles.key = ${schema.metadataCrew.job} WHERE ${inArray(schema.metadataCrew.personId, traits.creditPersonIds)} GROUP BY ${schema.metadataCrew.metadataId}`,
		);
	}
	if (traits.topCast.length > 0) {
		parts.push(
			sql`SELECT ${schema.metadataCast.metadataId} AS metadata_id, 'cast' AS kind, 15 AS weight FROM ${schema.metadataCast} WHERE ${inArray(schema.metadataCast.personId, traits.topCast)}`,
		);
	}

	return parts.length > 0 ? sql.join(parts, sql` UNION ALL `) : undefined;
}

function buildScoresCte(traits: SQL): SQL {
	return sql`WITH traits AS (${traits}), scores AS (
		SELECT metadata_id,
			SUM(CASE kind WHEN 'genre' THEN 30 WHEN 'keyword' THEN 12 WHEN 'cast' THEN 15 ELSE 0 END)
			+ CASE WHEN MAX(CASE WHEN kind = 'collection' THEN 1 ELSE 0 END) = 1 THEN -100 ELSE 0 END
			+ MAX(CASE WHEN kind = 'credit' THEN weight ELSE 0 END) AS weight
		FROM traits
		GROUP BY metadata_id
	)`;
}

interface RankedRow {
	id: string;
	score: number;
	total: number;
}

interface SimilarPageContext {
	client: MoreLikeThisClient;
	metadataId: string;
	typeScore: number;
	typeFilter: SQL;
	ratingFilter: SQL;
	limit: number;
	offset: number;
}

/**
 * No job or role name is read: providers name crew jobs freely (TMDB "Director",
 * a MAL role, any language) and store a department such as "Acting" as the cast
 * role. Crew counts by the census weight of its job, cast by billing order.
 */
function collectSimilarityTraits(source: MoreLikeThisSource, roleWeights: ReadonlyMap<string, number>): SimilarityTraits {
	const creditPersonIds = new Set<string>();
	for (const crew of source.crew ?? []) {
		if (crew.job && roleWeights.has(crew.job) && crew.data?.id) creditPersonIds.add(crew.data.id);
	}
	// The sort is stable, so a sortOrder tie straddling the cut can make the
	// fifth slot caller-dependent (real catalog: 2 titles differ in order only, sets equal).
	const topCast = (source.cast ?? [])
		.flatMap((cast) => (cast.data?.id ? [{ id: cast.data.id, sortOrder: cast.sortOrder ?? 0 }] : []))
		.toSorted((left, right) => left.sortOrder - right.sortOrder)
		.slice(0, 5)
		.map((cast) => cast.id);

	return {
		collectionIds: pluckValidIds(source.collections),
		genreIds: pluckValidIds(source.genres),
		keywordIds: pluckValidIds(source.keywords),
		creditPersonIds: [...creditPersonIds],
		roleWeights,
		topCast,
	};
}

function readFallbackRows({ client, metadataId, typeScore, typeFilter, ratingFilter, limit, offset }: SimilarPageContext): RankedRow[] {
	return client.all<RankedRow>(sql`
		SELECT ${schema.metadata.id} AS id, ${typeScore} AS score, COUNT(*) OVER () AS total
		FROM ${schema.metadata}
		WHERE ${schema.metadata.id} <> ${metadataId}${typeFilter}${ratingFilter}
		ORDER BY score DESC, ${schema.metadata.id} DESC
		LIMIT ${limit + 1} OFFSET ${offset}
	`);
}

function readFallbackTotal({ client, metadataId, typeFilter, ratingFilter }: SimilarPageContext): number {
	return (
		client.get<{ total: number }>(
			sql`SELECT COUNT(*) AS total FROM ${schema.metadata} WHERE ${schema.metadata.id} <> ${metadataId}${typeFilter}${ratingFilter}`,
		)?.total ?? 0
	);
}

function readScoredRows(
	{ client, metadataId, typeScore, typeFilter, ratingFilter, limit, offset }: SimilarPageContext,
	cte: SQL,
): RankedRow[] {
	return client.all<RankedRow>(sql`
		${cte}
		SELECT ${schema.metadata.id} AS id, scores.weight + ${typeScore} AS score, COUNT(*) OVER () AS total
		FROM scores CROSS JOIN ${schema.metadata} ON ${schema.metadata.id} = scores.metadata_id
		WHERE ${schema.metadata.id} <> ${metadataId}${typeFilter}${ratingFilter}
		ORDER BY score DESC, ${schema.metadata.id} DESC
		LIMIT ${limit + 1} OFFSET ${offset}
	`);
}

function readScoredTotal({ client, metadataId, typeFilter, ratingFilter }: SimilarPageContext, cte: SQL): number {
	return (
		client.get<{ total: number }>(sql`
		${cte}
		SELECT COUNT(*) AS total
		FROM scores CROSS JOIN ${schema.metadata} ON ${schema.metadata.id} = scores.metadata_id
		WHERE ${schema.metadata.id} <> ${metadataId}${typeFilter}${ratingFilter}
	`)?.total ?? 0
	);
}

function pageIds(rows: RankedRow[], limit: number): string[] {
	// The read fetches one lookahead row to learn whether a next page exists; truncating the
	// mapped ids keeps a single array instead of the slice-then-map pair, for a validated limit.
	const ids = rows.map((row) => row.id);
	if (ids.length > limit) ids.length = limit;

	return ids;
}

function sliceSimilarWindow(ranked: { ids: string[]; total: number }, limit: number, offset: number): { ids: string[]; total: number } {
	return { ids: ranked.ids.slice(offset, offset + limit), total: ranked.total };
}

/** A window holds every ranked id when its length reaches the total; otherwise only pages ending inside it can slice. */
function canServeFromSimilarWindow(ranked: { ids: string[]; total: number }, limit: number, offset: number): boolean {
	if (limit < 0 || offset < 0) return false;

	return ranked.ids.length >= ranked.total || offset + limit <= ranked.ids.length;
}

function rankSimilarIds(
	client: MoreLikeThisClient,
	metadataId: string,
	source: MoreLikeThisSource,
	page: {
		limit: number;
		offset: number;
		tx?: DatabaseTransaction | undefined;
		contentRatingPolicy?: ContentRatingPolicyFilter | undefined;
	},
): { ids: string[]; total: number } {
	const { limit, offset } = page;
	const traits = collectSimilarityTraits(source, findCrewRoleWeights(page.tx));
	const context: SimilarPageContext = {
		client,
		metadataId,
		typeScore: source.type ? 50 : 0,
		typeFilter: source.type ? sql` AND ${schema.metadata.type} = ${source.type}` : sql``,
		ratingFilter: page.contentRatingPolicy ? sql` AND ${buildContentRatingPolicyFilter(page.contentRatingPolicy)}` : sql``,
		limit,
		offset,
	};
	const traitUnion = buildTraitUnion(traits);

	if (!traitUnion) {
		const rows = readFallbackRows(context);
		const ids = pageIds(rows, limit);

		return { ids, total: ids.length === 0 && offset > 0 ? readFallbackTotal(context) : (rows[0]?.total ?? 0) };
	}

	const cte = buildScoresCte(traitUnion);
	const rows = readScoredRows(context, cte);
	const ids = pageIds(rows, limit);

	return { ids, total: ids.length === 0 && offset > 0 ? readScoredTotal(context, cte) : (rows[0]?.total ?? 0) };
}

export async function getMoreLikeThis<F extends string>(
	host: MoreLikeThisHost,
	{
		metadataId,
		source: preFetchedSource,
		contentRatingPolicy,
		fields,
		limit,
		offset,
		tx,
	}: {
		metadataId: string;
		source?: MoreLikeThisSource | undefined;
		contentRatingPolicy?: ContentRatingPolicyFilter | undefined;
		fields?: FieldsConfig<F> | undefined;
		limit: number;
		offset: number;
		tx?: DatabaseTransaction | undefined;
	},
): Promise<{ total: number; data: Array<LocalMetadataCard<F>> }> {
	const client = databaseFactory.getClient({ tx });
	// The generation prefix retires a window the moment a catalog write clears
	// the cache, so a fill that loads its source after this point cannot
	// republish old traits under the live generation. The generation is read
	// here, after a pre-fetching caller already loaded its source, so a write
	// landing between that load and this call can publish stale traits under
	// the new generation for up to the TTL; the no-republish claim holds only
	// for the internally loaded source below. Traits (and therefore ranking)
	// are viewer-independent; the rating ceiling is part of the key because
	// it filters the page before paging, and
	// fields only shape the hydration below, which runs once per request.
	// A pre-fetched source is only the miss-path shortcut: both production
	// callers fetch the same trait rows for the title (catalog reads via
	// findSimilarSource, the 1.6 details view via its loaded card), and
	// collectSimilarityTraits reduces either to the same unordered trait sets,
	// so either caller's window serves the other unchanged. A transaction
	// caller stays unshared: its traits and crew weights are read inside the
	// transaction, so they must never publish to (or read) the shared window.
	let ratingKey = "all-ratings";
	if (contentRatingPolicy) {
		ratingKey = `${contentRatingPolicy.includeUnrated}:${[...contentRatingPolicy.allowedRatings].toSorted().join("|")}`;
	}
	const cacheKey = `${similarGeneration}\u0000${metadataId}\u0000${ratingKey}`;
	const shared = tx === undefined;
	const cached = shared ? similarIdsCache.get(cacheKey) : null;
	let page: { ids: string[]; total: number } | undefined;
	if (cached !== null && canServeFromSimilarWindow(cached, limit, offset)) {
		page = sliceSimilarWindow(cached, limit, offset);
	}

	if (!page) {
		let source = preFetchedSource;
		if (!source) {
			source = loadSourceTraits(client, metadataId, findCrewRoleWeights(tx));
			if (!source) {
				host.logger.warn("Metadata not found for recommendations", { metadataId });

				return { total: 0, data: [] };
			}
		}

		if (shared && limit >= 0 && offset >= 0 && offset + limit <= SIMILAR_IDS_WINDOW) {
			const ranked = rankSimilarIds(client, metadataId, source, {
				limit: SIMILAR_IDS_WINDOW,
				offset: 0,
				tx,
				contentRatingPolicy,
			});
			similarIdsCache.set(cacheKey, ranked);
			page = sliceSimilarWindow(ranked, limit, offset);
		} else {
			page = rankSimilarIds(client, metadataId, source, { limit, offset, tx, contentRatingPolicy });
		}
	}

	const { ids, total } = page;
	if (ids.length === 0) return { total, data: [] };

	const data = await host.findMany({
		where: inArray(schema.metadata.id, ids),
		fields,
		tx,
	});

	const dataMap = toMap(data, (item) => item.id);

	return { total, data: ids.map((id) => dataMap.get(id)).filter((v) => isNotNullish(v)) };
}
