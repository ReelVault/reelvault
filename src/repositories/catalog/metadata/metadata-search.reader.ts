import type { GlobalSearchResponse } from "@reelvault/sdk/common";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { filterLike, filterStartsWith } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { metadataImageOn, posterImagesOn } from "@/integrations/drizzle-orm/utils/join-conditions.utils";
import { titleMatchFilter } from "@/repositories/catalog/metadata-filters.utils";
import { toMap } from "@/utils/array/array.utils";
import { ftsMatchQuery } from "@/utils/media/media-match/fts-query.utils";
import { fuzzyTitleDistancePrepared, prepareFuzzyQuery } from "@/utils/media/media-match/fuzzy.matcher";
import { prepareSearchNeedle, titlePrefixPatterns, titleSearchRelevancePrepared } from "@/utils/media/media-match/search-relevance.utils";
import { isNullish } from "@/utils/types/type.utils";

const WHITESPACE_RE = /\s+/;
/** bm25 buries short exact titles, so rank a wider candidate pool before applying the limit. */
const FTS_CANDIDATE_MULTIPLIER = 4;
/** Candidates past this count switch from the id-list probe to the LIKE scan. */
const FUZZY_CANDIDATE_CAP = 400;
/** One more than the cap, so a probe over the cap is detected without counting every match. */
const FUZZY_PROBE_LIMIT = FUZZY_CANDIDATE_CAP + 1;

/** Prefix-first LIKE scan over a small named lookup table (collections, genres); wildcards in the term match literally. */
function findNamedMatches(
	client: ReturnType<typeof databaseFactory.getClient>,
	table: typeof schema.collections | typeof schema.genres,
	term: string,
	limit: number,
) {
	return client
		.select({ id: table.id, name: table.name })
		.from(table)
		.where(filterLike(table.name, term))
		.orderBy(sql`CASE WHEN ${filterStartsWith(table.name, term)} THEN 0 ELSE 1 END`, table.name)
		.limit(limit);
}

interface TitleCandidate {
	id: string;
	title: string;
	type: "movie" | "tv_show";
	originalTitle: string | null;
}

/**
 * Cheap index seek over `metadata_title_id_latest_media_idx` for titles starting with the
 * term. bm25 can bury an exact title in the FTS top-N, so these rows keep the
 * pool fair; the diacritic-aware ordering still happens in JS.
 */
export async function findTitlePrefixCandidates(
	client: ReturnType<typeof databaseFactory.getClient>,
	searchTerm: string,
	limit: number,
): Promise<TitleCandidate[]> {
	const patterns = titlePrefixPatterns(searchTerm);
	if (patterns.length === 0) return [];

	const projection = {
		id: schema.metadata.id,
		title: schema.metadata.title,
		type: schema.metadata.type,
		originalTitle: schema.metadata.originalTitle,
	};
	// One OR over the case variants: SQLite turns it into a multi-index OR, so
	// most patterns seek the title index instead of scanning the catalog.
	const rows = await client
		.select(projection)
		.from(schema.metadata)
		.where(
			sql.join(
				patterns.map((pattern) => sql`${schema.metadata.title} GLOB ${pattern}`),
				sql` or `,
			),
		)
		.orderBy(schema.metadata.title)
		.limit(limit);

	return [...new Map(rows.map((row) => [row.id, row])).values()];
}

interface PosterInfo {
	imageId: string;
	updatedAt: Date;
}

function posterMap<TRow extends { imageId: string; imageUpdatedAt: Date }>(
	rows: TRow[],
	keyOf: (row: TRow) => string,
): Map<string, PosterInfo> {
	return toMap(rows, keyOf, (row) => ({ imageId: row.imageId, updatedAt: row.imageUpdatedAt }));
}

function attachPosters<T extends { id: string }>(items: T[], posters: Map<string, PosterInfo>) {
	return items.map((item) => {
		const poster = posters.get(item.id);

		return {
			...item,
			imageId: poster?.imageId ?? null,
			imageUpdatedAt: poster?.updatedAt ?? null,
		};
	});
}

/**
 * Keeps the `limit` candidates with the lowest (tier, index) in one pass.
 * `best` stays sorted by that pair; a candidate whose insertion point is the
 * end of a full list ranks behind the worst kept entry, so it is skipped.
 */
function rankTitleCandidates(
	candidates: TitleCandidate[],
	needle: string,
	limit: number,
): Array<{ id: string; title: string; type: "movie" | "tv_show" }> {
	const best: Array<{ row: TitleCandidate; tier: number; index: number }> = [];
	for (let index = 0; index < candidates.length; index++) {
		const row = candidates[index];
		if (!row) continue;

		const tier = Math.min(
			titleSearchRelevancePrepared(needle, row.title),
			row.originalTitle ? titleSearchRelevancePrepared(needle, row.originalTitle) : 5,
		);
		let insertAt = best.length;
		while (insertAt > 0) {
			const previous = best[insertAt - 1];
			if (!previous || previous.tier <= tier) break;

			insertAt--;
		}

		if (best.length >= limit && insertAt === best.length) continue;

		best.splice(insertAt, 0, { row, tier, index });
		if (best.length > limit) best.pop();
	}

	return best.map(({ row: { id, title, type } }) => ({ id, title, type }));
}

export async function searchGlobal({ term, limit }: { term: string; limit: number }): Promise<GlobalSearchResponse> {
	const searchTerm = term.trim();
	if (!searchTerm) return { titles: [], people: [], collections: [], genres: [] };
	const needle = prepareSearchNeedle(searchTerm);

	const client = databaseFactory.getClient();
	// Titles and people go through the trigger-maintained FTS5 index instead
	// of leading-wildcard LIKE scans per keystroke. Small lookup tables
	// (collections, genres) keep the LIKE scan.
	const metadataMatch = ftsMatchQuery(searchTerm);

	let rawTitles: TitleCandidate[] = [];
	if (metadataMatch) {
		// FTS5 virtual tables are not part of the Drizzle schema; the joined
		// `metadata` columns are still interpolated from `schema`.
		rawTitles = client.all<TitleCandidate>(sql`
				SELECT m.id AS id, m.title AS title, m.type AS type, m.original_title AS originalTitle
				FROM metadata_fts
				JOIN metadata m ON m.id = metadata_fts.metadata_id
				WHERE metadata_fts MATCH ${metadataMatch}
				ORDER BY rank
				LIMIT ${limit * FTS_CANDIDATE_MULTIPLIER}
			`);
	}
	const prefixCandidates = await findTitlePrefixCandidates(client, searchTerm, limit);
	const candidates = [...new Map([...rawTitles, ...prefixCandidates].map((row) => [row.id, row])).values()];
	const rankedTitles = rankTitleCandidates(candidates, needle, limit);
	// Typo tolerance: when the prefix index leaves results sparse, a bounded
	// fuzzy pass over close candidates fills the gap (ranked by edit distance,
	// appended after the exact matches).
	let fuzzyTitles: Awaited<ReturnType<typeof fuzzyTitleSearch>> = [];
	if (rankedTitles.length < limit) {
		fuzzyTitles = await fuzzyTitleSearch(client, searchTerm, limit, rankedTitles);
	}
	let peopleRows: Array<{ id: string; name: string; imageId: string | null; imageUpdatedAt: number | null }> = [];
	if (metadataMatch) {
		peopleRows = client.all<{ id: string; name: string; imageId: string | null; imageUpdatedAt: number | null }>(sql`
				SELECT p.id AS id, p.name AS name, p.image_id AS imageId, i.updated_at AS imageUpdatedAt
				FROM people_fts
				JOIN people p ON p.id = people_fts.person_id
				LEFT JOIN images i ON i.id = p.image_id
				WHERE people_fts MATCH ${metadataMatch}
				ORDER BY rank
				LIMIT ${limit}
			`);
	}
	// Raw SQL bypasses drizzle's column mappers — updated_at is stored as unix seconds.
	const people = peopleRows.map((row) => ({
		...row,
		imageUpdatedAt: isNullish(row.imageUpdatedAt) ? null : new Date(row.imageUpdatedAt * 1000),
	}));
	const [rawCollections, genres] = await Promise.all([
		findNamedMatches(client, schema.collections, searchTerm, limit),
		findNamedMatches(client, schema.genres, searchTerm, limit),
	]);

	const matchedTitles = [...rankedTitles, ...fuzzyTitles];
	const titlePosterQuery = () =>
		client
			.select({
				metadataId: schema.metadataImages.metadataId,
				imageId: schema.metadataImages.imageId,
				imageUpdatedAt: schema.images.updatedAt,
			})
			.from(schema.metadataImages)
			.innerJoin(schema.images, metadataImageOn)
			.where(
				and(
					inArray(
						schema.metadataImages.metadataId,
						matchedTitles.map((t) => t.id),
					),
					eq(schema.metadataImages.imageType, "poster"),
				),
			);
	const collectionPosterQuery = () =>
		client
			.select({
				collectionId: schema.metadataCollections.collectionId,
				imageId: schema.metadataImages.imageId,
				imageUpdatedAt: schema.images.updatedAt,
			})
			.from(schema.metadataCollections)
			.innerJoin(schema.metadataImages, posterImagesOn(schema.metadataCollections.metadataId))
			.innerJoin(schema.images, metadataImageOn)
			.where(
				inArray(
					schema.metadataCollections.collectionId,
					rawCollections.map((c) => c.id),
				),
			);

	const [titlePosters, collectionPosters] = await Promise.all([
		matchedTitles.length > 0 ? titlePosterQuery() : [],
		rawCollections.length > 0 ? collectionPosterQuery() : [],
	]);

	const titlePosterMap = posterMap(titlePosters, (row) => row.metadataId);
	const collectionPosterMap = posterMap(collectionPosters, (row) => row.collectionId);

	const titles = attachPosters(matchedTitles, titlePosterMap);
	const collections = attachPosters(rawCollections, collectionPosterMap);

	return { titles, people, collections, genres };
}

/**
 * Typo-tolerant fallback for the FTS5 prefix search. Candidates come from a
 * bounded LIKE over the leading characters of the longest query token (a
 * shared prefix is what most typos keep), then get ranked in JS by edit
 * distance against the title words. Anything beyond the distance budget is
 * dropped; the budget scales with token length: max(2, len/4).
 */
async function fuzzyTitleSearch(
	client: ReturnType<typeof databaseFactory.getClient>,
	searchTerm: string,
	limit: number,
	exactMatches: ReadonlyArray<{ id: string }>,
): Promise<Array<{ id: string; title: string; type: "movie" | "tv_show" }>> {
	const rawTokens = searchTerm.toLowerCase().split(WHITESPACE_RE);
	let longestToken: string | undefined;
	for (const t of rawTokens) {
		if (t.length >= 3 && (!longestToken || t.length > longestToken.length)) {
			longestToken = t;
		}
	}

	const token = longestToken;
	if (!token) return [];

	// Trigram probe instead of scanning the whole catalog with LIKE on every
	// uncached miss. A three-character substring that is not in the trigram
	// index cannot match the escaped LIKE either (the trigram tokenizer is a
	// superset), so an empty probe returns early; a small match set is fetched
	// by rowid, and only a large one keeps the early-stopping LIKE scan (the
	// popularity index stops it after 400 matches). The LIKE stays in every
	// path, so results are exactly the ones the scan produced before.
	const slice = token.slice(0, 3);
	const matchTerm = `"${slice.replaceAll('"', '""')}"`;
	const probe = client.all<{ rowid: number }>(
		sql`SELECT rowid FROM metadata_title_trigram WHERE metadata_title_trigram MATCH ${matchTerm} LIMIT ${FUZZY_PROBE_LIMIT}`,
	);
	if (probe.length === 0) return [];

	const projection = { id: schema.metadata.id, title: schema.metadata.title, type: schema.metadata.type };
	let candidates: Array<{ id: string; title: string; type: "movie" | "tv_show" }>;
	if (probe.length <= FUZZY_CANDIDATE_CAP) {
		candidates = await client
			.select(projection)
			.from(schema.metadata)
			.where(
				and(
					sql`rowid IN (SELECT value FROM json_each(${JSON.stringify(probe.map((row) => row.rowid))}))`,
					titleMatchFilter(slice, "contains"),
				),
			)
			.orderBy(desc(schema.metadata.popularity))
			.limit(FUZZY_CANDIDATE_CAP);
	} else {
		candidates = await client
			.select(projection)
			.from(schema.metadata)
			.where(titleMatchFilter(slice, "contains"))
			.orderBy(desc(schema.metadata.popularity))
			.limit(FUZZY_CANDIDATE_CAP);
	}

	const maxDistance = Math.max(2, Math.floor(token.length / 4));
	const prepared = prepareFuzzyQuery(token, maxDistance);
	const exactIds = new Set(exactMatches.map((match) => match.id));
	const scored: Array<(typeof candidates)[number] & { distance: number }> = [];
	for (const candidate of candidates) {
		const distance = fuzzyTitleDistancePrepared(prepared, candidate.title);
		if (distance !== null && !exactIds.has(candidate.id)) {
			scored.push({ ...candidate, distance });
		}
	}

	scored.sort((left, right) => left.distance - right.distance);

	return scored.slice(0, limit - exactMatches.length).map(({ id, title, type }) => ({ id, title, type }));
}
