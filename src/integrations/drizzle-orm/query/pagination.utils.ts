import type { PaginatedResponse, PaginationConfig, PaginationQuery } from "@reelvault/sdk/common";
import { systemSettingsStore } from "@/config/system-settings.store";
import { assertPaginationOffset, resolvePaginationInput } from "@/utils/http/pagination.utils";

/** Parses URL parameters, applies limits and builds the pagination config (the default limit is a system setting). */
export function parsePagination(query: PaginationQuery): PaginationConfig {
	return resolvePageParams(query, { defaultLimit: systemSettingsStore.get("api.pagination.defaultLimit") });
}

/** Clamps page/limit to the configured bounds (admin defaults vary per endpoint) and computes the offset. */
export function resolvePageParams(
	query: { page?: number | undefined; limit?: number | undefined },
	options: { defaultLimit: number; maxLimit?: number | undefined },
): PaginationConfig {
	const page = resolvePaginationInput("page", query.page);
	const limit = resolvePaginationInput("limit", query.limit, options);
	const offset = (page - 1) * limit;
	assertPaginationOffset(offset);

	return { page, limit, offset };
}

/** Server-local page shape: the SDK still declares `PaginatedResponse` without `hasMore`. */
export type PageResponseWithHasMore<T> = PaginatedResponse<T> & { hasMore: boolean };

/** Pagination meta without rows, for admin lists that assemble their own `data`. */
export interface PageMetaWithHasMore {
	page: number;
	limit: number;
	total: number;
	totalPages: number;
	hasMore: boolean;
}

/** Builds a paginated response; without `data` it returns just the pagination meta. Zero pages for an empty result. */
export function createPageResponse<T>(args: { total: number; pagination: PaginationConfig; data: T[] }): PageResponseWithHasMore<T>;
export function createPageResponse(args: { total: number; pagination: PaginationConfig }): PageMetaWithHasMore;
export function createPageResponse<T>({
	total,
	pagination,
	data,
}: {
	total: number;
	pagination: PaginationConfig;
	data?: T[] | undefined;
}): PageResponseWithHasMore<T> | PageMetaWithHasMore {
	const totalPages = total > 0 ? Math.ceil(total / pagination.limit) : 0;
	const meta = { page: pagination.page, limit: pagination.limit, total, totalPages };

	if (data === undefined) return { ...meta, hasMore: pagination.page < totalPages };

	return { ...meta, data, hasMore: pagination.page < totalPages };
}
