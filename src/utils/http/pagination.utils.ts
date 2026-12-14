import { serverConstants } from "@/config/server/server.constants";
import { DomainError } from "@/utils/errors/domain.errors";
import { clamp } from "@/utils/math/math.utils";

/**
 * Cursor and offset pagination cannot be combined: past page one the two would
 * silently resolve to one mode. `page=1` with a cursor is the same first page.
 */
export function assertPaginationMode(query: { cursor?: string | undefined; page?: number | undefined }): void {
	// Every comparison against NaN is false, so a non-finite page would slip
	// past the conflict check below just as it slips past `clamp`.
	if (query.page !== undefined && !Number.isFinite(query.page)) {
		throw new DomainError("validation", "Pagination page must be a finite number", {
			code: "validation.pagination_not_finite",
			params: { field: "page" },
		});
	}
	if (query.cursor && (query.page ?? 1) > 1) {
		throw new DomainError("validation", "Cursor and page cannot be combined", {
			code: "validation.pagination_mode_conflict",
		});
	}
}

export interface PaginationBounds {
	defaultLimit?: number | undefined;
	defaultPage?: number | undefined;
	maxLimit?: number | undefined;
}

/**
 * Refuses an offset that would make SQLite walk more rows than the configured
 * ceiling. Called where the offset is computed, before any query is built, so a
 * deep page costs one comparison rather than an index scan.
 */
export function assertPaginationOffset(offset: number): void {
	const maxOffset = serverConstants.api.pagination.maxOffset;
	if (!Number.isFinite(offset)) {
		throw new DomainError("validation", "Pagination offset must be a finite number", {
			code: "validation.pagination_not_finite",
		});
	}
	if (offset > maxOffset) {
		throw new DomainError("validation", "Pagination offset exceeds the maximum row offset", {
			code: "validation.pagination_offset_exceeded",
			params: { offset, maxOffset },
		});
	}
}

/**
 * Resolves one offset-pagination field to its clamped value. Both the HTTP
 * schema decode and the repository parse call this, so the server bounds in
 * `serverConstants.api.pagination` are applied in exactly one place.
 */
export function resolvePaginationInput(field: "page" | "limit", value: number | undefined, options?: PaginationBounds): number {
	// `clamp` passes NaN straight through and every ceiling comparison against it
	// is false, so a non-finite effective value or bound would reach SQL
	// unbounded. Only the source actually used is checked: an explicit value
	// makes a non-finite default irrelevant, and vice versa.
	const fallback = field === "page" ? 1 : serverConstants.api.pagination.maxLimit;
	const effective = value ?? (field === "page" ? options?.defaultPage : options?.defaultLimit) ?? fallback;
	const maxLimit = field === "limit" ? (options?.maxLimit ?? serverConstants.api.pagination.maxLimit) : undefined;
	if (!Number.isFinite(effective) || (maxLimit !== undefined && !Number.isFinite(maxLimit))) {
		throw new DomainError("validation", "Pagination value must be a finite number", {
			code: "validation.pagination_not_finite",
			params: { field },
		});
	}

	if (field === "page") {
		return clamp(effective, 1, serverConstants.api.pagination.maxPage);
	}

	return clamp(effective, 1, maxLimit ?? serverConstants.api.pagination.maxLimit);
}
