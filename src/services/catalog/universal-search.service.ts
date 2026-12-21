import {
	SEARCH_RESULT_TYPES,
	type SearchResultType,
	type UniversalSearchFilters,
	type UniversalSearchResponse,
	UniversalSearchResponseSchema,
} from "@reelvault/sdk/common";
import type { SearchOperationInput } from "@reelvault/sdk/plugin";
import { FormatRegistry } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { findCardContentRatings, type RatedCardKey } from "@/repositories/catalog/metadata/content-rating.reader";
import { searchUniversal as readUniversalSearch } from "@/repositories/catalog/universal-search.reader";
import { contentRatingPolicyForProfile, isRatingAllowed } from "@/services/users/ratings/content-rating.service";
import { pluginOperationBus } from "@/system/extensions/plugin.operations";
import { DomainError } from "@/utils/errors/domain.errors";
import { resolvePaginationInput } from "@/utils/http/pagination.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely, type SafeExecuteContext } from "@/utils/safe-execute/safe-execute.utils";
import { isRecord } from "@/utils/types/type.utils";

// The SDK wire-timestamp format, registered for raw `Value.Check` calls outside Elysia.
const WIRE_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
FormatRegistry.Set("date-time", (value: string) => WIRE_TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value)));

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

/** Identifies a hit the core reader returned, so an injected hit can be told apart. */
function hitKey(hit: { type: SearchResultType; id: string }): string {
	return `${hit.type}:${hit.id}`;
}

export async function searchUniversal(query: UniversalSearchQuery, profileId?: string): Promise<UniversalSearchResponse> {
	return await runSafely(searchLog, "searchUniversal", async () => {
		const input = normalizeSearchInput(query);
		let projection = parseFields({ fields: input.fields });
		const contentRatingPolicy = await contentRatingPolicyForProfile(profileId);
		const restricted = contentRatingPolicy !== undefined;
		// The per-hit decision reads a set; the SQL predicate reads the list.
		const ratingPolicy = contentRatingPolicy
			? { allowedRatings: new Set(contentRatingPolicy.allowedRatings), includeUnrated: contentRatingPolicy.includeUnrated }
			: undefined;
		const coreHitKeys = new Set<string>();

		// Execute only reads the operation input (validation, then reader
		// arguments); it must never mutate it, because when the before chain
		// echoes it the bus reuses that frozen input for the after phase.
		const hits = await pluginOperationBus.run("search.query", input, async (operationInput) => {
			const validated = validateSearchInput(operationInput);
			// A rewrite that kept the requested fields reuses the parse above; only
			// a changed fields string is parsed (and thereby re-validated) here.
			if (validated.fields !== input.fields) {
				projection = parseFields({ fields: validated.fields });
			}

			// The ceiling pages and counts the title branches in SQL; the reader
			// returns the requested page instead of materializing every match.
			const page = await readUniversalSearch({
				q: validated.q,
				types: validated.types,
				page: validated.page,
				limit: validated.limit,
				...(contentRatingPolicy ? { contentRatingPolicy } : {}),
			});
			for (const hit of page.data) coreHitKeys.add(hitKey(hit));

			return page;
		});

		// Projection is a transport concern: validate the full response the
		// operation returns before trimming cards to the requested fields.
		if (pluginOperationBus.hasPhase("search.query", "after") && !Value.Check(UniversalSearchResponseSchema, hits)) {
			throw new DomainError("validation", "Search operation returned an invalid response", {
				code: "validation.search_response_invalid",
			});
		}

		if (!restricted) return { ...hits, data: hits.data.map((hit) => applyFields(hit, projection)) };

		// Core hits already passed the SQL ceiling; only a hit a plugin added can be
		// above it. Filtering just those keeps an excluded title from occupying a
		// page slot without re-reading the core page's ratings.
		const injectedKeys = hits.data.flatMap((hit) => {
			const key = ratedKey(hit);
			return key && !coreHitKeys.has(hitKey(hit)) ? [key] : [];
		});
		const ratings = await findCardContentRatings(injectedKeys);
		const excluded = hits.data.filter((hit) => {
			const key = ratedKey(hit);
			if (!key || coreHitKeys.has(hitKey(hit)) || !ratingPolicy) return false;

			return !isRatingAllowed(ratings.get(key.id), ratingPolicy);
		});

		if (excluded.length === 0) return { ...hits, data: hits.data.map((hit) => applyFields(hit, projection)) };

		const excludedKeys = new Set(excluded.map((hit) => hitKey(hit)));
		const data = hits.data.filter((hit) => !excludedKeys.has(hitKey(hit)));
		const total = hits.total === null ? null : hits.total - excluded.length;
		const totalPages = total === null || total <= 0 ? 0 : Math.ceil(total / hits.limit);

		return {
			...hits,
			total,
			totalPages,
			hasMore: hits.page < totalPages,
			data: data.map((hit) => applyFields(hit, projection)),
		};
	});
}
