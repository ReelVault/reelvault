import type { IncludeQuery, MetadataState } from "@reelvault/sdk/common";
import { playbackProgressService } from "@/services/playback/progress/playback-progress.service";
import { watchlistService } from "@/services/users/watchlist/watchlist.service";
import { DomainError } from "@/utils/errors/domain.errors";

const INCLUDE_NAMES: ReadonlySet<string> = new Set(["state"]);

/** Attribute groups of the title row; each rides a list/by-id row only when its `include` name is asked for. */
const ATTRIBUTE_GROUPS = ["images", "genres", "companies", "keywords", "cast", "crew", "rating", "collections"] as const;

/** Relation keys that never ride a pruned title row: `providers` is answered as `externalIds`, `lockedFields` is internal. */
const NON_RESPONSE_RELATIONS = ["providers", "lockedFields"] as const;

/** Drops the non-response relations and every attribute group the caller did not ask for, leaving the core plus the requested fragments. */
export function pruneMetadataRow<T extends object>(row: T, includes: ReadonlySet<string>): T {
	const base = { ...row };
	for (const relation of NON_RESPONSE_RELATIONS) Reflect.deleteProperty(base, relation);
	for (const group of ATTRIBUTE_GROUPS) {
		if (!includes.has(group)) Reflect.deleteProperty(base, group);
	}

	return base;
}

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
	const ids: string[] = [];
	for (const row of page.data) {
		if (row.id !== undefined) ids.push(row.id);
	}
	const [watchlist, watch] = await Promise.all([
		watchlistService.getStatuses(ids, profileId),
		playbackProgressService.getWatchStatuses(ids, profileId),
	]);
	const inWatchlist = new Map<string, boolean>();
	for (const status of watchlist.statuses) inWatchlist.set(status.metadataId, status.inWatchlist);
	const watchById = new Map<string, (typeof watch.statuses)[number]>();
	for (const status of watch.statuses) watchById.set(status.metadataId, status);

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
