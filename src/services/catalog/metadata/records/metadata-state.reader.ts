import { type IncludeQuery, type MetadataConfiguration, MetadataSchema, type MetadataState } from "@reelvault/sdk/common";
import type { LocalMetadataCard } from "@/repositories/catalog/metadata-relations/relations.types";
import { playlistItemsRepository } from "@/repositories/playlists/playlist-items.repository";
import { playbackProgressService } from "@/services/playback/progress/playback-progress.service";
import { parseIncludes } from "@/utils/http/include.utils";

const INCLUDE_NAMES: ReadonlySet<string> = new Set(["state"]);

/** Attribute groups of the title row; each rides a list/by-id row only when its `include` name is asked for. */
const ATTRIBUTE_GROUPS = ["images", "genres", "companies", "keywords", "cast", "crew", "rating", "collections"] as const;

/** Relation keys that never ride a pruned title row: `providers` is answered as `externalIds`, `lockedFields` is internal. */
const NON_RESPONSE_RELATIONS = ["providers", "lockedFields"] as const;

/** Administrator configuration columns and internal bookkeeping; never ride a title row flat — admins read the configuration fragment on the by-id read instead. */
const NON_RESPONSE_COLUMNS = [
	"stableKey",
	"primaryProviderId",
	"sortTitle",
	"numberingMode",
	"budget",
	"revenue",
	"popularity",
	"matchScore",
	"hasMissingTranslation",
	"titleKey",
	"sortTitleKey",
	"hasPoster",
	"ratingValue",
	"castOrder",
] as const;

/** Drops the non-response relations and every attribute group the caller did not ask for, leaving the core plus the requested fragments. */
export function pruneMetadataRow<T extends object>(row: T, includes: ReadonlySet<string>): T {
	const base = { ...row };
	for (const relation of NON_RESPONSE_RELATIONS) Reflect.deleteProperty(base, relation);
	for (const column of NON_RESPONSE_COLUMNS) Reflect.deleteProperty(base, column);
	for (const group of ATTRIBUTE_GROUPS) {
		if (!includes.has(group)) Reflect.deleteProperty(base, group);
	}

	return base;
}

/** The list's `include` names, validated; an unknown name is refused rather than silently ignored. */
export function parseMetadataIncludes(include: IncludeQuery["include"], allowed: ReadonlySet<string> = INCLUDE_NAMES): ReadonlySet<string> {
	return parseIncludes(include, allowed);
}

/** Adds the profile's default-list flag and watch status to every row that carries an `id`. */
export async function withMetadataState<T extends { data: Array<{ id?: string }> }>(
	page: T,
	profileId: string,
): Promise<T & { data: Array<T["data"][number] & { state?: MetadataState }> }> {
	const ids: string[] = [];
	for (const row of page.data) {
		if (row.id !== undefined) ids.push(row.id);
	}
	const [inDefaultList, watch] = await Promise.all([
		playlistItemsRepository.findDefaultListIds(profileId, ids),
		playbackProgressService.getWatchStatuses(ids, profileId),
	]);
	const watchById = new Map<string, (typeof watch.statuses)[number]>();
	for (const status of watch.statuses) watchById.set(status.metadataId, status);

	return {
		...page,
		data: page.data.map((row) => {
			const status = row.id === undefined ? undefined : watchById.get(row.id);
			if (row.id === undefined || status === undefined) return row;

			return {
				...row,
				state: { inDefaultList: inDefaultList.has(row.id), status: status.status, progressPercent: status.progressPercent },
			};
		}),
	};
}

/** The frozen core of `GET /metadata/:id`: the `Metadata` schema's own fields. */
const METADATA_CORE_FIELDS: readonly string[] = Object.keys(MetadataSchema.properties);

/** Attribute groups of the title row; each is loaded only when its `include` name is asked for. */
const BY_ID_ATTRIBUTE_GROUPS = ["images", "genres", "companies", "keywords", "cast"] as const;

/**
 * The fields mask handed to the by-id read: the caller's `fields` projection when
 * given, otherwise the core, plus every requested attribute group (and the two
 * internal loads `collection` and `externalIds` are read from). Unrequested
 * groups the projection named are stripped from the assembled response below.
 */
export function byIdFieldsMask(userFields: string | undefined, includes: ReadonlySet<string>): string {
	let base: string[];
	if (userFields) {
		base = userFields
			.split(",")
			.map((field) => field.trim())
			.filter((field) => field.length > 0);
	} else {
		base = [...METADATA_CORE_FIELDS];
	}
	const extras: string[] = [];
	for (const group of BY_ID_ATTRIBUTE_GROUPS) {
		if (includes.has(group)) extras.push(group);
	}
	if (includes.has("collection") || includes.has("collections")) extras.push("collections");
	if (includes.has("externalIds")) extras.push("providers");
	if (includes.has("crew")) extras.push("crew");
	if (includes.has("rating")) extras.push("rating");
	if (includes.has("configuration"))
		extras.push(
			"stableKey",
			"primaryProviderId",
			"sortTitle",
			"numberingMode",
			"budget",
			"revenue",
			"popularity",
			"matchScore",
			"hasMissingTranslation",
		);

	return [...new Set([...base, ...extras])].join(",");
}

/** The administrator configuration fragment of a title row, nested from its flat stored columns. */
export function metadataConfigurationFragment(row: LocalMetadataCard): MetadataConfiguration {
	return {
		stableKey: row.stableKey,
		primaryProviderId: row.primaryProviderId,
		sortTitle: row.sortTitle,
		numberingMode: row.numberingMode,
		budget: row.budget,
		revenue: row.revenue,
		popularity: row.popularity,
		matchScore: row.matchScore,
		hasMissingTranslation: row.hasMissingTranslation,
	};
}
