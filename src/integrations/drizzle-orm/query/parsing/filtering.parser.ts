import { and, eq, exists, gte, inArray, lte, or, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";

import { serverConstants } from "@/config/server/server.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { trimAndFilter } from "@/utils/array/array.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { isNotNullish } from "@/utils/types/type.utils";

export function filterEquals(column: SQLiteColumn, value: string | number | boolean): SQL {
	return eq(column, value);
}

export function filterInArray(column: SQLiteColumn, values: string[] | undefined): SQL | undefined {
	if (!values) return undefined;

	return inArray(column, values);
}

export function filterGte(column: SQLiteColumn, value: string | number | boolean): SQL {
	return gte(column, value);
}

export function filterLte(column: SQLiteColumn, value: string | number | boolean): SQL {
	return lte(column, value);
}

const LIKE_WILDCARD_REGEX = /[\\%_]/g;

/** Wildcards are matched literally: a user searching "50%" means the literal text, not "50" followed by anything. */
function escapeLike(term: string): string {
	return term.replaceAll(LIKE_WILDCARD_REGEX, (char) => `\\${char}`);
}

/** OR of the given conditions; matches nothing when none are given. */
export function anyOf(...conditions: Array<SQL | undefined>): SQL {
	return or(...conditions) ?? sql`1 = 0`;
}

export function filterLike(column: SQLiteColumn, searchTerm: string): SQL {
	return sql`${column} LIKE ${`%${escapeLike(searchTerm)}%`} ESCAPE ${"\\"}`;
}

/** A prefix match — the same literal-wildcard rule as {@link filterLike}. */
export function filterStartsWith(column: SQLiteColumn, prefix: string): SQL {
	return sql`${column} LIKE ${`${escapeLike(prefix)}%`} ESCAPE ${"\\"}`;
}

/** The single filter-size rule, shared by comma-separated and explicit id lists. */
function assertFilterValueLimit(values: string[]): void {
	const max = serverConstants.database.filters.maxValues;
	if (values.length > max) {
		throw new DomainError("validation", `Filter must not contain more than ${max} values`, {
			code: "validation.filter_too_many_values",
			params: { max },
		});
	}
}

/**
 * How a many-to-many filter is expressed: `in` materializes the junction match
 * once as an IN list, `exists` probes the junction per candidate row. Which one
 * is faster depends on the size of the match set, so callers choose per filter
 * from measurements, never by default.
 */
export type RelationFilterShape = "in" | "exists";

export function filterM2M(
	column: SQLiteColumn,
	values: string | string[] | undefined,
	junctionTable: SQLiteTable,
	junctionColumn: SQLiteColumn,
	junctionField: SQLiteColumn,
	shape: RelationFilterShape = "in",
): SQL | undefined {
	if (!values) return undefined;

	const ids = Array.isArray(values) ? values : parseCommaSeparated(values);
	if (!ids || ids.length === 0) return undefined;

	assertFilterValueLimit(ids);

	if (shape === "exists") {
		return exists(
			databaseFactory
				.getClient()
				.select({ one: sql`1` })
				.from(junctionTable)
				.where(and(eq(junctionColumn, column), inArray(junctionField, ids))),
		);
	}

	return inArray(
		column,
		databaseFactory.getClient().select({ col: junctionColumn }).from(junctionTable).where(inArray(junctionField, ids)),
	);
}

export function combineFilters(conditions: Array<SQL | undefined>): SQL | undefined {
	const validConditions = conditions.filter((condition) => isNotNullish(condition));

	return validConditions.length > 0 ? and(...validConditions) : undefined;
}

export function parseCommaSeparated(value: string | undefined): string[] | undefined {
	if (!value) return undefined;

	const values = trimAndFilter(value.split(","));
	assertFilterValueLimit(values);

	return values;
}

/**
 * The SDK id/name list primitives accept either repeated keys (array) or one
 * comma-separated value. Both forms land here before `inArray`, so neither can
 * bypass the shared filter-size limit.
 */
export function parseIdList(value: string | string[] | undefined): string[] | undefined {
	if (Array.isArray(value)) {
		const values = trimAndFilter(value);
		if (values.length === 0) return undefined;

		assertFilterValueLimit(values);
		return values;
	}

	return parseCommaSeparated(value);
}

/** The first id of a list — the bounded log-tail reader serves one file at a time. */
export function firstId(value: string | string[] | undefined): string | undefined {
	return Array.isArray(value) ? value[0] : value;
}
