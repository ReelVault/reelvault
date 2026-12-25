import type { BulkItemResult, BulkResult, ErrorCode, Image } from "@reelvault/sdk/common";
import type { ProviderSeasonResult } from "@reelvault/sdk/plugin";

import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { providerService } from "@/plugins/capabilities/provider.service";
import { clearUniversalSearchNamedCache } from "@/repositories/catalog/universal-search.reader";
import { imageRepository } from "@/repositories/images/images.repository";
import { IMAGE_WIRE_FIELDS, toWireImage } from "@/repositories/shared/wire-serialization.utils";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { CATALOG_LIST_PATH_PREFIXES, invalidateResponseBodiesForPathPrefixes } from "@/utils/cache/response-body.cache";
import { assertFound, bulkErrorCodeOf } from "@/utils/errors/domain.errors";

/** The one owned image of an episode or season as its include fragment; re-reads the row only when the caller did not pass `imageId`. */
export async function ownedImageEntries(
	knownImageId: string | null | undefined,
	loadOwner: () => Promise<{ imageId: string | null } | undefined>,
	entityName: string,
	entityId: string,
	imageType: "thumbnail" | "poster",
): Promise<Array<{ imageType: string; data: Image | null }>> {
	let imageId = knownImageId;
	if (imageId === undefined) {
		const owner = await loadOwner();
		assertFound(owner, entityName, entityId);
		imageId = owner.imageId;
	}
	if (imageId === null) return [];

	const image = await imageRepository.findById({
		primaryId: imageId,
		fields: parseFields({ fields: IMAGE_WIRE_FIELDS }),
	});
	let data: Image | null = null;
	if (image) data = toWireImage(image);

	return [{ imageType, data }];
}

/** Maps raw provider entries to the { providerId, externalId } shape used by fetcher APIs. */
export function mapProviderLinks(providers: ReadonlyArray<{ name: string; externalId: string }>) {
	return providers.map((provider) => ({ providerId: provider.name, externalId: provider.externalId }));
}

/** Extracts the first provider result that carries metadata. */
export function findFirstProviderResult<T extends { metadata?: unknown }>(results: T[]): T["metadata"] | undefined {
	return results.find((r) => r.metadata)?.metadata;
}

/** First provider entry per integer key (invalid or duplicate keys skipped) — O(1) lookup instead of `.find()` in nested loops. */
export function firstWinsByNumber<T>(items: readonly T[], keyOf: (item: T) => string | number | undefined): Map<number, T> {
	const map = new Map<number, T>();
	for (const item of items) {
		const key = Number(keyOf(item));
		if (Number.isInteger(key) && !map.has(key)) map.set(key, item);
	}

	return map;
}

/** First season payload returned by the linked providers (results are pre-filtered to non-null metadata). */
export async function fetchSeason(
	links: ReadonlyArray<{ providerId: string; externalId: string }>,
	seasonNumber: number,
	language?: string,
): Promise<ProviderSeasonResult | undefined> {
	const providerSeasons = await providerService.fetchSeasonFromLinks(links, seasonNumber, language);

	return findFirstProviderResult(providerSeasons);
}

/** Fetches the episodes the linked providers list for one season, in the given language (the title's library language). */
export function seasonEpisodesFetcher(
	links: ReadonlyArray<{ providerId: string; externalId: string }>,
	language: string | undefined,
): (seasonNumber: number) => Promise<ProviderSeasonResult["episodes"]> {
	return async (seasonNumber) => (await fetchSeason(links, seasonNumber, language))?.episodes;
}

/** Deterministic season external id used when the provider has no season entry. */
export function fallbackSeasonExternalId(metadataId: string, seasonNumber: number | string): string {
	return `${metadataId}-s${seasonNumber}`;
}

/** Deterministic episode external id used when the provider has no episode entry. */
export function fallbackEpisodeExternalId(metadataId: string, seasonNumber: number | string, episodeNumber: number | string): string {
	return `${metadataId}-s${seasonNumber}-e${episodeNumber}`;
}

/** Flushes cached catalog list responses after a write that changes what they embed. */
export function invalidateCatalogLists(): void {
	// Named-entity rows (companies/genres/keywords/collections CRUD) feed
	// universal search too, so their cached matches retire with the lists.
	clearUniversalSearchNamedCache();
	invalidateResponseBodiesForPathPrefixes(CATALOG_LIST_PATH_PREFIXES);
}

/**
 * Runs one item of a bulk action. A failure becomes the item's code (a domain error keeps its own code), so one
 * bad item never stops the rest of the selection, and no exception text is returned.
 */
export async function runBulkItem(id: string, refresh: () => Promise<unknown>, fallbackCode: ErrorCode): Promise<BulkItemResult> {
	try {
		await refresh();

		return { id, status: "ok" };
	} catch (error) {
		return { id, status: "error", code: bulkErrorCodeOf(error, fallbackCode) };
	}
}

/**
 * Runs a bulk action over `ids` one after another (order preserved, duplicates
 * dropped): every item reports its own outcome and one failure never stops the
 * rest. Returns the shared `BulkResult` envelope every bulk endpoint expects.
 */
export async function runBulkItems(
	ids: readonly string[],
	runOne: (id: string) => Promise<unknown>,
	fallbackCode: ErrorCode,
	signal?: AbortSignal,
): Promise<BulkResult> {
	const results: BulkItemResult[] = [];
	for (const id of new Set(ids)) {
		throwIfAborted(signal);
		results.push(await runBulkItem(id, () => runOne(id), fallbackCode));
	}

	const failed = results.filter((result) => result.status === "error").length;

	return { dryRun: false, summary: { ok: results.length - failed, failed, skipped: 0 }, results };
}
