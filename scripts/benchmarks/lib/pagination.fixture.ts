import { serverConstants } from "@/config/server/server.constants";

/**
 * The server rejects any computed row offset above this ceiling before SQL.
 * Benchmarks must build deep pages inside it, otherwise the scenario measures
 * a 400 validation response instead of a catalog read.
 */
export const maxAcceptedOffset = serverConstants.api.pagination.maxOffset;

/** Deepest page number whose offset is still accepted for the given page size. */
export function deepestAcceptedPage(limit: number): number {
	return Math.floor(maxAcceptedOffset / limit) + 1;
}

/** The offset that deepest accepted page actually walks (e.g. 9,984 at limit 24). */
export function deepestAcceptedOffset(limit: number): number {
	return (deepestAcceptedPage(limit) - 1) * limit;
}
