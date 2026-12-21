import { and, eq, gt, isNotNull, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

import { DomainError } from "@/utils/errors/domain.errors";
import { safeParseJson } from "@/utils/text/json.utils";
import { isNonEmptyString, isRecord } from "@/utils/types/type.utils";

const LIST_CURSOR_VERSION = 1;

function invalidCursor(): DomainError {
	return new DomainError("validation", "Invalid pagination cursor", { code: "validation.invalid_cursor" });
}

/** The cursor of a list page names only its last row; the sort value is read back from that row. */
export function encodeListCursor(lastId: string): string {
	return Buffer.from(JSON.stringify({ v: LIST_CURSOR_VERSION, id: lastId })).toString("base64url");
}

/** The id of the row a list cursor points past; a cursor that is not ours is a validation error. */
export function decodeListCursor(cursor: string): string {
	// base64url decoding never throws: malformed input becomes text that fails the shape check below.
	const parsed = safeParseJson(Buffer.from(cursor, "base64url").toString("utf8"));
	if (isRecord(parsed) && parsed.v === LIST_CURSOR_VERSION && isNonEmptyString(parsed.id)) return parsed.id;

	throw invalidCursor();
}

export function missingCursorRow(): DomainError {
	return invalidCursor();
}

/**
 * The rows that follow the anchor row in `ORDER BY column, key` (both in `order`).
 * A null sort value is the smallest value, so it is handled apart from the
 * comparison operators, which never match null.
 */
export function listKeysetCondition({
	column,
	key,
	order,
	anchorId,
	anchorValue,
}: {
	column: SQLiteColumn;
	key: SQLiteColumn;
	order: "asc" | "desc";
	anchorId: string;
	anchorValue: unknown;
}): SQL {
	const never = sql`0`;
	if (anchorValue === null) {
		const sameNull = and(isNull(column), order === "asc" ? gt(key, anchorId) : lt(key, anchorId));
		if (order === "desc") return sameNull ?? never;

		return or(isNotNull(column), sameNull) ?? never;
	}
	const tied = and(eq(column, anchorValue), order === "asc" ? gt(key, anchorId) : lt(key, anchorId));
	if (order === "asc") return or(gt(column, anchorValue), tied) ?? never;

	return or(lt(column, anchorValue), isNull(column), tied) ?? never;
}
