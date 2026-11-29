import {
	SEARCH_RESULT_TYPES,
	type SearchResultType,
	type UniversalSearchFilters,
	type UniversalSearchResponse,
} from "@reelvault/sdk/common";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { searchUniversal as readUniversalSearch } from "@/repositories/universal-search.reader";
import { DomainError } from "@/utils/domain.errors";
import { createLogger } from "@/utils/logger.utils";
import { resolvePaginationInput } from "@/utils/pagination.utils";
import { runSafely, type SafeExecuteContext } from "@/utils/safe-execute.utils";

const searchLog: SafeExecuteContext = { serviceName: "UniversalSearchService", logger: createLogger("UniversalSearchService") };

/** The route validates the raw encoding; the service validates the literals and removes duplicates. */
type UniversalSearchQuery = Omit<UniversalSearchFilters, "types"> & { types?: string | string[] | undefined };

function parseTypes(types: UniversalSearchQuery["types"]): SearchResultType[] | undefined {
	if (types === undefined) return undefined;

	const values = Array.isArray(types) ? types : types.split(",");
	const result: SearchResultType[] = [];
	for (const value of values) {
		const type = SEARCH_RESULT_TYPES.find((candidate) => candidate === value);
		if (!type) {
			throw new DomainError("validation", `Unsupported search result type '${value}'`, {
				code: "validation.invalid_search_type",
				params: { type: value },
			});
		}
		if (!result.includes(type)) result.push(type);
	}

	return result;
}

export async function searchUniversal(query: UniversalSearchQuery): Promise<UniversalSearchResponse> {
	return await runSafely(searchLog, "searchUniversal", async () => {
		const page = resolvePaginationInput("page", query.page);
		const limit = resolvePaginationInput("limit", query.limit, { defaultLimit: 24 });
		const hits = await readUniversalSearch({ q: query.q.trim(), types: parseTypes(query.types), page, limit });
		const fields = parseFields({ fields: query.fields });

		return { ...hits, data: hits.data.map((hit) => applyFields(hit, fields)) };
	});
}
