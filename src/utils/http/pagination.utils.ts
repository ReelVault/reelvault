import { serverConstants } from "@/config/server/server.constants";
import { DomainError } from "@/utils/errors/domain.errors";
import { clamp } from "@/utils/math/math.utils";

/**
 * Cursor and offset pagination cannot be combined: past page one the two would
 * silently resolve to one mode. `page=1` with a cursor is the same first page.
 */
export function assertPaginationMode(query: { cursor?: string | undefined; page?: number | undefined }): void {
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
	// is false, so a non-finite value would reach SQL unbounded.
	if (value !== undefined && !Number.isFinite(value)) {
		throw new DomainError("validation", "Pagination value must be a finite number", {
			code: "validation.pagination_not_finite",
			params: { field },
		});
	}

	if (field === "page") {
		return clamp(value ?? options?.defaultPage ?? 1, 1, serverConstants.api.pagination.maxPage);
	}

	return clamp(
		value ?? options?.defaultLimit ?? serverConstants.api.pagination.maxLimit,
		1,
		options?.maxLimit ?? serverConstants.api.pagination.maxLimit,
	);
}
