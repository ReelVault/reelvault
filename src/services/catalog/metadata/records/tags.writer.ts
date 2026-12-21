import { sidecarSyncService } from "@/modules/metadata-sidecars/sidecar-sync.service";
import { metadataPersistenceRepository } from "@/repositories/catalog/metadata/metadata-persistence.repository";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { unitOfWorkRepository } from "@/repositories/shared/unit-of-work.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { metadataLog } from "@/services/catalog/metadata/metadata.logger";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { assertFound } from "@/utils/errors/domain.errors";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { invalidateReadCaches } from "./read-caches.utils";

interface TagRow {
	name: string;
}

function tagNames(rows: readonly TagRow[]): string[] {
	return rows.map((row) => row.name);
}

/**
 * Replaces the complete tag set of a title. The names are already normalized
 * and bounded by the caller; this writer applies the same post-write hooks as
 * an admin metadata edit (cache invalidation, sidecar sync, events, audit).
 */
export async function setTags(metadataId: string, tags: readonly string[], context?: AdminAuditContext): Promise<void> {
	await runSafely(metadataLog, "setTags", async () => {
		const before = await metadataRepository.findByIdForRead(metadataId, { fields: "id,keywords" });
		assertFound(before, "Metadata", metadataId);

		await unitOfWorkRepository.run(async (tx) => await metadataPersistenceRepository.replaceKeywords(metadataId, tags, tx));

		invalidateReadCaches();
		pluginEventBus.publish("metadata.saved", { metadataId });
		sidecarSyncService.scheduleSync(metadataId);

		recordAuditSafe(
			{
				action: "update",
				resourceType: "metadata_tags",
				resourceId: metadataId,
				before: tagNames(before.keywords),
				after: [...tags],
				context,
			},
			metadataLog.logger,
		);
	});
}
