import type { IncludeQuery, MetadataState } from "@reelvault/sdk/common";
import { playbackProgressService } from "@/services/playback/progress/playback-progress.service";
import { watchlistService } from "@/services/users/watchlist/watchlist.service";
import { DomainError } from "@/utils/errors/domain.errors";

const INCLUDE_NAMES: ReadonlySet<string> = new Set(["state"]);

/** The list's `include` names, validated; an unknown name is refused rather than silently ignored. */
export function parseMetadataIncludes(include: IncludeQuery["include"], allowed: ReadonlySet<string> = INCLUDE_NAMES): ReadonlySet<string> {
	const names = (Array.isArray(include) ? include : (include ?? "").split(","))
		.map((name) => name.trim())
		.filter((name) => name.length > 0);
	for (const name of names) {
		if (!allowed.has(name)) {
			throw new DomainError("validation", "Unknown include", { code: "validation.invalid_include", params: { include: name } });
		}
	}

	return new Set(names);
}

/** Adds the profile's watchlist flag and watch status to every row that carries an `id`. */
export async function withMetadataState<T extends { data: Array<{ id?: string }> }>(
	page: T,
	profileId: string,
): Promise<T & { data: Array<T["data"][number] & { state?: MetadataState }> }> {
	const ids = page.data.flatMap((row) => (row.id === undefined ? [] : [row.id]));
	const [watchlist, watch] = await Promise.all([
		watchlistService.getStatuses(ids, profileId),
		playbackProgressService.getWatchStatuses(ids, profileId),
	]);
	const inWatchlist = new Map(watchlist.statuses.map((status) => [status.metadataId, status.inWatchlist]));
	const watchById = new Map(watch.statuses.map((status) => [status.metadataId, status]));

	return {
		...page,
		data: page.data.map((row) => {
			const status = row.id === undefined ? undefined : watchById.get(row.id);
			if (row.id === undefined || status === undefined) return row;

			return {
				...row,
				state: { inWatchlist: inWatchlist.get(row.id) ?? false, status: status.status, progressPercent: status.progressPercent },
			};
		}),
	};
}
