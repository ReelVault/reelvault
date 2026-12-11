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

/** Admin pagination meta — zero pages for an empty result, like `createPageResponse`. */
export function buildAdminPagination({ total, page, limit }: { total: number; page: number; limit: number }) {
	const totalPages = total > 0 ? Math.ceil(total / limit) : 0;

	return { page, limit, total, totalPages, hasMore: page < totalPages };
}

/** Builds a paginated response. */
export function createPageResponse<T>({
	total,
	pagination,
	data,
}: {
	total: number;
	pagination: PaginationConfig;
	data: T[];
}): PageResponseWithHasMore<T> {
	const totalPages = total > 0 ? Math.ceil(total / pagination.limit) : 0;

	return {
		page: pagination.page,
		limit: pagination.limit,
		total,
		totalPages,
		data,
		hasMore: pagination.page < totalPages,
	};
}

/** Builds a paginated response with the offset `hasMore` flag. */
export function buildPageResponse<T>(args: { total: number; pagination: PaginationConfig; data: T[] }): PageResponseWithHasMore<T> {
	return createPageResponse(args);
}
