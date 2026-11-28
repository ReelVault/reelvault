import { serverConstants } from "@/config/server/server.constants";
import { clamp } from "@/utils/math.utils";

export interface PaginationBounds {
	defaultLimit?: number | undefined;
	defaultPage?: number | undefined;
	maxLimit?: number | undefined;
}

/**
 * Resolves one offset-pagination field to its clamped value. Both the HTTP
 * schema decode and the repository parse call this, so the server bounds in
 * `serverConstants.api.pagination` are applied in exactly one place.
 */
export function resolvePaginationInput(field: "page" | "limit", value: number | undefined, options?: PaginationBounds): number {
	if (field === "page") {
		return clamp(value ?? options?.defaultPage ?? 1, 1, serverConstants.api.pagination.maxPage);
	}

	return clamp(
		value ?? options?.defaultLimit ?? serverConstants.api.pagination.maxLimit,
		1,
		options?.maxLimit ?? serverConstants.api.pagination.maxLimit,
	);
}
