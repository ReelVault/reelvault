import type { SortQuery } from "@reelvault/sdk/common";

import type { QueryMap } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { isRecord } from "@/utils/types/type.utils";

/** String literals a TypeBox schema declares, including unions nested in intersections. */
function declaredLiterals(schema: unknown): string[] {
	if (!isRecord(schema)) return [];
	if (typeof schema.const === "string") return [schema.const];

	return [
		...(Array.isArray(schema.anyOf) ? schema.anyOf.flatMap(declaredLiterals) : []),
		...(Array.isArray(schema.allOf) ? schema.allOf.flatMap(declaredLiterals) : []),
	];
}

function declaredKeys(schema: unknown): string[] {
	if (!(isRecord(schema) && isRecord(schema.properties))) return [];

	return Object.keys(schema.properties);
}

export interface QueryMapGaps {
	missingFilters: string[];
	missingSorts: string[];
	extraFilters: string[];
	extraSorts: string[];
}

/**
 * A filter or sort key in the public schema with no entry in the repository's
 * query map is silently ignored at runtime. Comparing the two key sets makes
 * adding a contract key fail the suite until its SQL handler arrives.
 */
export function checkQueryMapCompleteness<TFilters extends object, TSorting extends SortQuery>(options: {
	filters: unknown;
	sorting: unknown;
	queryMap: QueryMap<TFilters, TSorting>;
	/** Server-derived keys (never accepted from the client) that are not part of the public schema. */
	internalFilters?: readonly string[] | undefined;
}): QueryMapGaps {
	const { filters, sorting, queryMap, internalFilters = [] } = options;
	const schemaFilters = declaredKeys(filters).toSorted();
	const mapFilters = Object.keys(queryMap.filters).toSorted();
	const sortBy = isRecord(sorting) && isRecord(sorting.properties) ? sorting.properties.sortBy : undefined;
	const schemaSorts = declaredLiterals(sortBy).toSorted();
	const mapSorts = Object.keys(queryMap.orderBy).toSorted();

	return {
		missingFilters: schemaFilters.filter((key) => !mapFilters.includes(key)),
		missingSorts: schemaSorts.filter((key) => !mapSorts.includes(key)),
		extraFilters: mapFilters.filter((key) => !(schemaFilters.includes(key) || internalFilters.includes(key))),
		extraSorts: mapSorts.filter((key) => !schemaSorts.includes(key)),
	};
}
