import type { MetadataState } from "@reelvault/sdk/common";

import { withMetadataState } from "@/services/catalog/metadata/records/metadata-state.reader";
import { mediaService } from "@/services/media/media-files/media-files.service";
import { isRecord } from "@/utils/types/type.utils";

export function stringField(entity: unknown, key: string): string | undefined {
	if (!isRecord(entity)) return undefined;

	const value = entity[key];

	return typeof value === "string" ? value : undefined;
}

/** The fragments of one list page, loaded once for the page and keyed for row assembly. */
export interface MediaFileListFragments {
	artifactsByFileId: Map<string, Awaited<ReturnType<typeof mediaService.listArtifacts>>>;
	chaptersByFileId: Map<string, Awaited<ReturnType<typeof mediaService.listChapters>>>;
	stateByMetadataId: Map<string, MetadataState>;
}

/** The active profile's title states for the page's deduplicated metadata ids — one batched read. */
async function loadStateByMetadataId(metadataIds: readonly string[], profileId: string | undefined): Promise<Map<string, MetadataState>> {
	const stateByMetadataId = new Map<string, MetadataState>();
	if (profileId === undefined || metadataIds.length === 0) return stateByMetadataId;

	const page = await withMetadataState({ data: metadataIds.map((id) => ({ id })) }, profileId);
	for (const row of page.data) {
		if (row.state !== undefined) stateByMetadataId.set(row.id, row.state);
	}

	return stateByMetadataId;
}

/**
 * Loads the requested fragments for the whole page in one read each: the rows
 * already prove their files exist, so no per-row existence read runs.
 */
export async function mediaFileListFragments(
	entities: readonly unknown[],
	included: ReadonlySet<string>,
	profileId: string | undefined,
): Promise<MediaFileListFragments> {
	const fileIds: string[] = [];
	const metadataIds: string[] = [];
	const seenFileIds = new Set<string>();
	const seenMetadataIds = new Set<string>();
	for (const entity of entities) {
		const mediaFileId = stringField(entity, "id");
		if (mediaFileId !== undefined && !seenFileIds.has(mediaFileId)) {
			seenFileIds.add(mediaFileId);
			fileIds.push(mediaFileId);
		}
		const metadataId = stringField(entity, "metadataId");
		if (metadataId !== undefined && !seenMetadataIds.has(metadataId)) {
			seenMetadataIds.add(metadataId);
			metadataIds.push(metadataId);
		}
	}

	const [artifactsByFileId, chaptersByFileId, stateByMetadataId] = await Promise.all([
		included.has("artifacts")
			? mediaService.listArtifactsByMediaFileIds(fileIds)
			: new Map<string, Awaited<ReturnType<typeof mediaService.listArtifacts>>>(),
		included.has("chapters")
			? mediaService.listChaptersByMediaFileIds(fileIds)
			: new Map<string, Awaited<ReturnType<typeof mediaService.listChapters>>>(),
		included.has("state") ? loadStateByMetadataId(metadataIds, profileId) : new Map<string, MetadataState>(),
	]);

	return { artifactsByFileId, chaptersByFileId, stateByMetadataId };
}
