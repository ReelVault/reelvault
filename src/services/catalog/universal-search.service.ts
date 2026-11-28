import {
	SEARCH_RESULT_TYPES,
	type SearchResultType,
	type UniversalSearchFilters,
	type UniversalSearchResponse,
} from "@reelvault/sdk/common";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { searchUniversal as readUniversalSearch } from "@/repositories/universal-search.reader";
import { createLogger } from "@/utils/logger.utils";
import { resolvePaginationInput } from "@/utils/pagination.utils";
import { runSafely, type SafeExecuteContext } from "@/utils/safe-execute.utils";

const searchLog: SafeExecuteContext = { serviceName: "UniversalSearchService", logger: createLogger("UniversalSearchService") };

/** The query schema already validated the literals; this only merges both encodings and removes duplicates. */
function parseTypes(types: UniversalSearchFilters["types"]): SearchResultType[] | undefined {
	if (types === undefined) return undefined;

	const values = Array.isArray(types) ? types : types.split(",");
	const result: SearchResultType[] = [];
	for (const value of values) {
		const type = SEARCH_RESULT_TYPES.find((candidate) => candidate === value);
		if (type && !result.includes(type)) result.push(type);
	}

	return result;
}

export async function searchUniversal(query: UniversalSearchFilters): Promise<UniversalSearchResponse> {
	return await runSafely(searchLog, "searchUniversal", async () => {
		const page = resolvePaginationInput("page", query.page);
		const limit = resolvePaginationInput("limit", query.limit, { defaultLimit: 24 });
		const hits = await readUniversalSearch({ q: query.q.trim(), types: parseTypes(query.types), page, limit });
		const fields = parseFields({ fields: query.fields });

		return { ...hits, data: hits.data.map((hit) => applyFields(hit, fields)) };
	});
}
