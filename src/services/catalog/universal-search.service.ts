import {
	SEARCH_RESULT_TYPES,
	type SearchResultType,
	type UniversalSearchFilters,
	type UniversalSearchResponse,
	UniversalSearchResponseSchema,
} from "@reelvault/sdk/common";
import type { SearchOperationInput } from "@reelvault/sdk/plugin";
import { Value } from "@sinclair/typebox/value";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { findCardContentRatings, type RatedCardKey } from "@/repositories/metadata/kids-content.reader";
import { searchUniversal as readUniversalSearch } from "@/repositories/universal-search.reader";
import { isRatingAllowedForKids } from "@/services/users/kids-content.service";
import { resolveProfilePolicy } from "@/services/users/profile-policy.service";
import { pluginOperationBus } from "@/system/extensions/plugin.operations";
import { DomainError } from "@/utils/domain.errors";
import { createLogger } from "@/utils/logger.utils";
import { resolvePaginationInput } from "@/utils/pagination.utils";
import { runSafely, type SafeExecuteContext } from "@/utils/safe-execute.utils";
import { isRecord } from "@/utils/type.utils";

const searchLog: SafeExecuteContext = { serviceName: "UniversalSearchService", logger: createLogger("UniversalSearchService") };

/** The route validates the raw encoding; the service validates the literals and removes duplicates. */
type UniversalSearchQuery = Omit<UniversalSearchFilters, "types"> & { types?: string | string[] | undefined };

interface ValidatedSearchInput {
	q: string;
	types: SearchResultType[] | undefined;
	page: number;
	limit: number;
	fields: string | undefined;
}

function invalidType(value: unknown): DomainError {
	return new DomainError("validation", `Unsupported search result type '${String(value)}'`, {
		code: "validation.invalid_search_type",
		params: { type: String(value) },
	});
}

function invalidQuery(field: string): DomainError {
	return new DomainError("validation", `Invalid search ${field}`, {
		code: "validation.search_query_invalid",
		params: { field },
	});
}

function parseTypes(types: unknown): SearchResultType[] | undefined {
	if (types === undefined) return undefined;

	let values: readonly unknown[];
	if (Array.isArray(types)) values = types;
	else if (typeof types === "string") values = types.split(",");
	else throw invalidType(types);

	const result: SearchResultType[] = [];
	for (const value of values) {
		const type = SEARCH_RESULT_TYPES.find((candidate) => candidate === value);
		if (!type) throw invalidType(value);
		if (!result.includes(type)) result.push(type);
	}

	return result;
}

function normalizeSearchInput(query: UniversalSearchQuery): SearchOperationInput {
	const types = parseTypes(query.types);

	return {
		q: query.q.trim(),
		page: resolvePaginationInput("page", query.page),
		limit: resolvePaginationInput("limit", query.limit, { defaultLimit: 24 }),
		...(types === undefined ? {} : { types }),
		...(query.fields === undefined ? {} : { fields: query.fields }),
	};
}

function parsePositivePagination(value: unknown, field: "page" | "limit"): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw invalidQuery(field);

	return resolvePaginationInput(field, value, { defaultLimit: 24 });
}

/** A plugin may rewrite the input, so the call site re-checks every value before it reaches the reader. */
function validateSearchInput(input: SearchOperationInput): ValidatedSearchInput {
	if (!isRecord(input)) throw invalidQuery("input");

	const q = typeof input.q === "string" ? input.q.trim() : "";
	if (q.length < 2 || q.length > 200) throw invalidQuery("q");

	const fields = input.fields;
	if (fields !== undefined && typeof fields !== "string") throw invalidQuery("fields");

	return {
		q,
		types: parseTypes(input.types),
		page: parsePositivePagination(input.page, "page"),
		limit: parsePositivePagination(input.limit, "limit"),
		fields,
	};
}

/** A title hit is either a metadata row or, for an injected episode hit, an episode row. */
function ratedKey(hit: { type: SearchResultType; id: string }): RatedCardKey | undefined {
	if (hit.type === "movie" || hit.type === "tv_show") return { id: hit.id, type: "movie" };
	if (hit.type === "episode") return { id: hit.id, type: "episode" };
	return undefined;
}

export async function searchUniversal(query: UniversalSearchQuery, profileId?: string): Promise<UniversalSearchResponse> {
	return await runSafely(searchLog, "searchUniversal", async () => {
		const input = normalizeSearchInput(query);
		let projection = parseFields({ fields: input.fields });
		const policy = await resolveProfilePolicy(profileId);
		const restricted = policy.ceiling !== "unrestricted" || !policy.includeUnrated;

		const hits = await pluginOperationBus.run("search.query", input, async (operationInput) => {
			const validated = validateSearchInput(operationInput);
			projection = parseFields({ fields: validated.fields });

			const read = (page: number, limit: number) => readUniversalSearch({ q: validated.q, types: validated.types, page, limit });
			if (!restricted) return await read(validated.page, validated.limit);

			// The reader counts and pages in SQL. For a restricted profile read the
			// whole matched set first, so excluded titles cannot occupy a page slot
			// or inflate the total; the probe's own count bounds this scan.
			const probe = await read(1, 1);
			if (probe.total <= 1) return probe;
			return await read(1, probe.total);
		});

		// Projection is a transport concern: validate the full response the
		// operation returns before trimming cards to the requested fields.
		if (pluginOperationBus.hasPhase("search.query", "after") && !Value.Check(UniversalSearchResponseSchema, hits)) {
			throw new DomainError("validation", "Search operation returned an invalid response", {
				code: "validation.search_response_invalid",
			});
		}

		if (!restricted) return { ...hits, data: hits.data.map((hit) => applyFields(hit, projection)) };

		// Filtering runs before the field projection: asking for `contentRating`
		// in `fields` cannot resurrect a title the ceiling excludes.
		const keys = hits.data.flatMap((hit) => {
			const key = ratedKey(hit);
			return key ? [key] : [];
		});
		const ratings = await findCardContentRatings(keys);
		const allowed = hits.data.filter((hit) => {
			const key = ratedKey(hit);
			if (!key) return true;
			return isRatingAllowedForKids(ratings.get(key.id), policy.ceiling, policy.includeUnrated);
		});
		const offset = (hits.page - 1) * hits.limit;
		const totalPages = allowed.length > 0 ? Math.ceil(allowed.length / hits.limit) : 0;

		return {
			...hits,
			total: allowed.length,
			totalPages,
			hasMore: hits.page < totalPages,
			data: allowed.slice(offset, offset + hits.limit).map((hit) => applyFields(hit, projection)),
		};
	});
}
