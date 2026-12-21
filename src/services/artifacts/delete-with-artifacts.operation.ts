import type { Logger } from "@reelvault/sdk/common";

import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";

import { type MediaCleanupPlan, runMediaCleanup } from "./media-cleanup.cleaner";

export interface EntityDeleteFinalizer {
	resourceType: string;
	resourceId: string;
	/** The snapshot of the row before it was deleted. */
	before: unknown;
	/** Refreshes the caches the deleted row was part of. */
	invalidate: () => void | Promise<void>;
	context: AdminAuditContext | undefined;
	logger: Logger;
}

export interface DeleteWithArtifactsParams extends EntityDeleteFinalizer {
	/** The artifact blobs and subtitle files the deleted row owned. */
	cleanup: MediaCleanupPlan;
}

/**
 * The cache refresh and audit entry shared by every entity delete. Callers that
 * already streamed their own cleanup (library deletion) use this directly.
 */
export async function finalizeEntityDelete(params: EntityDeleteFinalizer): Promise<void> {
	const { resourceType, resourceId, before, invalidate, context, logger } = params;

	await invalidate();
	recordAuditSafe({ action: "delete", resourceType, resourceId, before, context }, logger);
}

/**
 * The tail every delete of an entity with artifacts shares: drop the artifact
 * blobs and subtitle files, refresh the caches the deleted row lived in, and
 * record the audit entry.
 *
 * The title, media file and library deletes each wrote the three steps out
 * again, and the order of the cache refresh and the audit record drifted apart
 * between them.
 */
export async function deleteWithArtifacts(params: DeleteWithArtifactsParams): Promise<void> {
	const { cleanup, ...finalizer } = params;
	// awaits: sequential — the cache is invalidated after the media cleanup
	await runMediaCleanup(cleanup);
	await finalizeEntityDelete(finalizer);
}
