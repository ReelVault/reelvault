import { gt, gte, isDriverValueEncoder, lt, lte, type SQL, sql, type SQLWrapper } from "drizzle-orm";

import { DomainError } from "@/utils/errors/domain.errors";
import { safeParseJson } from "@/utils/text/json.utils";
import { isFiniteNumber, isNonEmptyString, isRecord } from "@/utils/types/type.utils";

export interface CreatedAtCursor {
	createdAt: number;
	id: string;
}

/** Position on a `(sortValue, id)` ordering; `sortValue` is the effective sort key as stored. */
export interface SortValueCursor {
	sortValue: string;
	id: string;
}

export type KeysetCursor = CreatedAtCursor | SortValueCursor;
export type SortCursorKind = "title" | "sortTitle";
export type KeysetOrder = "asc" | "desc";

export interface KeysetMode {
	sort: SortCursorKind | "createdAt";
	order: KeysetOrder;
}

interface VersionedSortCursor extends SortValueCursor {
	v: 1;
	sort: SortCursorKind;
	order: KeysetOrder;
}

const CURSOR_VERSION = 1;

function invalidCursor(): DomainError {
	return new DomainError("validation", "Invalid pagination cursor", { code: "validation.invalid_cursor" });
}

function modeConflict(): DomainError {
	return new DomainError("validation", "Pagination cursor does not match the requested sort", {
		code: "validation.pagination_mode_conflict",
	});
}

function parseCursor(value: string): unknown {
	// base64url decoding never throws: malformed input becomes text that fails the JSON shape check below.
	return safeParseJson(Buffer.from(value, "base64url").toString("utf8"));
}

function isCreatedAtCursor(value: unknown): value is CreatedAtCursor {
	return isRecord(value) && isFiniteNumber(value.createdAt) && isNonEmptyString(value.id);
}

function isVersionedSortCursor(value: unknown): value is VersionedSortCursor {
	return (
		isRecord(value) &&
		value.v === CURSOR_VERSION &&
		(value.sort === "title" || value.sort === "sortTitle") &&
		(value.order === "asc" || value.order === "desc") &&
		isNonEmptyString(value.sortValue) &&
		isNonEmptyString(value.id)
	);
}

/** The original createdAt cursor shape, kept verbatim so issued cursors stay valid. */
export function encodeCursor(cursor: CreatedAtCursor): string {
	return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

/** A versioned, self-describing cursor for a title or sortTitle ordering. */
export function encodeSortCursor(sort: SortCursorKind, order: KeysetOrder, cursor: SortValueCursor): string {
	const versioned: VersionedSortCursor = { v: CURSOR_VERSION, sort, order, sortValue: cursor.sortValue, id: cursor.id };

	return Buffer.from(JSON.stringify(versioned)).toString("base64url");
}

export function decodeCursor(value: string): CreatedAtCursor {
	const parsed = parseCursor(value);
	if (isCreatedAtCursor(parsed)) return parsed;
	if (isVersionedSortCursor(parsed)) throw modeConflict();

	throw invalidCursor();
}

export function decodeSortCursor(value: string, sort: SortCursorKind, order: KeysetOrder): SortValueCursor {
	const parsed = parseCursor(value);
	if (isVersionedSortCursor(parsed)) {
		if (parsed.sort !== sort || parsed.order !== order) throw modeConflict();

		return { sortValue: parsed.sortValue, id: parsed.id };
	}
	if (isCreatedAtCursor(parsed)) throw modeConflict();

	throw invalidCursor();
}

export function encodeCursorForMode(mode: KeysetMode, cursor: KeysetCursor): string {
	if (mode.sort === "createdAt" && "createdAt" in cursor) return encodeCursor(cursor);
	if (mode.sort !== "createdAt" && "sortValue" in cursor) return encodeSortCursor(mode.sort, mode.order, cursor);

	throw invalidCursor();
}

/**
 * Decodes a cursor only when the query is in cursor mode — a cursor on any
 * other sort order is a client error, not a silently ignored parameter.
 */
export function decodeCursorFor(cursor: string | undefined, cursorMode: boolean, errorMessage: string): CreatedAtCursor | undefined {
	if (cursor && !cursorMode) throw new DomainError("validation", errorMessage, { code: "validation.cursor_not_supported" });

	return cursor && cursorMode ? decodeCursor(cursor) : undefined;
}

/** Cursor-mode decode for any supported keyset ordering; a mismatched sort or order conflicts. */
export function decodeCursorForMode(
	cursor: string | undefined,
	cursorMode: boolean,
	mode: KeysetMode,
	errorMessage: string,
): KeysetCursor | undefined {
	if (cursor && !cursorMode) throw new DomainError("validation", errorMessage, { code: "validation.cursor_not_supported" });
	if (!cursor) return undefined;

	return mode.sort === "createdAt" ? decodeCursor(cursor) : decodeSortCursor(cursor, mode.sort, mode.order);
}

/**
 * Keyset seek predicate for a `(date, id)` descending order: strictly older,
 * or same date with a smaller id. Written as one row value so SQLite turns it
 * into a single range on the `(date, id)` index; the expanded OR form gives no
 * range and scans every row from the start of the index (measured).
 *
 * The cursor carries milliseconds while timestamp columns store seconds, so
 * the date binds through the date column's own encoder instead of reaching the
 * driver unmapped.
 */
export function keysetWhere(dateColumn: SQLWrapper, idColumn: SQLWrapper, cursor: CreatedAtCursor): SQL {
	const date = new Date(cursor.createdAt);

	return sql`(${dateColumn}, ${idColumn}) < (${datePosition(date, dateColumn)}, ${cursor.id})`;
}

/**
 * The cursor date as a bound parameter. A timestamp column stores seconds
 * while the cursor carries milliseconds, so the value must pass through the
 * column's own encoder; a wrapper without one binds the date as given.
 */
function datePosition(date: Date, column: SQLWrapper): SQLWrapper {
	if (isDriverValueEncoder(column)) return sql.param(date, column);

	return sql.param(date);
}

function rowValueSeek(sortColumn: SQLWrapper, idColumn: SQLWrapper, cursor: SortValueCursor, order: KeysetOrder): SQL {
	const key = sql`(${sortColumn}, ${idColumn})`;
	const position = sql`(${cursor.sortValue}, ${cursor.id})`;

	return order === "asc" ? gt(key, position) : lt(key, position);
}

/** True row-value seek for a plain composite column index such as `(title, id)`. */
export function keysetRowValueWhere(sortColumn: SQLWrapper, idColumn: SQLWrapper, cursor: SortValueCursor, order: KeysetOrder): SQL {
	return rowValueSeek(sortColumn, idColumn, cursor, order);
}

/**
 * Row-value seek for an expression index. SQLite cannot turn a bare row-value
 * comparison on an expression into an index range; the boundary term drives the
 * seek while the row value applies the exact `(value, id)` position and collation.
 */
export function keysetExpressionRowValueWhere(
	sortColumn: SQLWrapper,
	idColumn: SQLWrapper,
	cursor: SortValueCursor,
	order: KeysetOrder,
): SQL {
	const boundary = order === "asc" ? gte(sortColumn, cursor.sortValue) : lte(sortColumn, cursor.sortValue);

	return sql`${boundary} AND ${rowValueSeek(sortColumn, idColumn, cursor, order)}`;
}
