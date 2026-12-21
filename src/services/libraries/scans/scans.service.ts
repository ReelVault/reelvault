import { LIBRARY_SCAN_WORKER_ID } from "@/config/worker-ids.utils";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { type ActiveLibraryScan, workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import { recordUpdateAudit } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { getLibraryForScan } from "@/services/libraries/crud.service";
import { librariesLog } from "@/services/libraries/libraries.logger";
import { assertFound } from "@/utils/errors/domain.errors";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { enqueueLibraryScan } from "@/workers/definitions/libraries/library-scan.worker";
import { enqueueDeduped } from "@/workers/utils/enqueue-deduped.utils";

import { buildLibraryScanDedupeKey, LIBRARY_SCAN_CATCH_UP_SUFFIX } from "./scan-dedupe.utils";

interface ScanRequest {
	libraryId: string;
	paths: string[];
	pathId?: string;
	/** Concrete files to diff when the watcher knows what changed; absent means a full path scan. */
	changedPaths?: string[] | undefined;
}

async function triggerLibraryScan(data: ScanRequest, dedupeKey: string) {
	return await enqueueDeduped({
		targets: [{ workerId: LIBRARY_SCAN_WORKER_ID, dedupeKey }],
		type: "library-scanning",
		reference: { type: "library", id: data.libraryId },
		label: "library scan",
		enqueue: (operationId, intakeOptions) => enqueueLibraryScan(data, { operationId }, undefined, intakeOptions),
		onDeduped: (operationId) => queueCatchUpScan(data, dedupeKey, operationId),
	});
}

/**
 * A scan request that loses the dedupe race still needs a diff of the CURRENT
 * disk state — the running scan may have walked the disk before the new files
 * landed. Queue at most one catch-up scan under a separate dedupe key; the
 * per-library run lock makes it execute after the active scan. It attaches to
 * the same operation, so both passes show up together.
 */
async function queueCatchUpScan(data: ScanRequest, dedupeKey: string, operationId: string): Promise<void> {
	try {
		const { workerService } = await import("@/workers/worker.service");
		const catchUpKey = `${dedupeKey}${LIBRARY_SCAN_CATCH_UP_SUFFIX}`;
		if (await workerService.findActiveItem(LIBRARY_SCAN_WORKER_ID, catchUpKey)) return;

		// A catch-up for a changed-path trigger must walk the whole path: it is the
		// fallback when a later burst cannot be merged into an already running job.
		const catchUpData = data.changedPaths === undefined ? data : { libraryId: data.libraryId, paths: data.paths, pathId: data.pathId };
		await enqueueLibraryScan(catchUpData, { operationId }, catchUpKey);
		librariesLog.logger.info("Scan already running — queued a catch-up scan for the latest disk state", {
			libraryId: data.libraryId,
			dedupeKey,
		});
	} catch (error) {
		// A failed catch-up must not fail the original scan request.
		librariesLog.logger.warn("Could not queue a catch-up library scan", { libraryId: data.libraryId, error });
	}
}

export async function scanLibrary(libraryId: string, context?: AdminAuditContext) {
	return await runSafely(librariesLog, "scan", async () => {
		const library = await getLibraryForScan(libraryId, { fields: "id,paths.path" });

		const data = {
			libraryId: library.id,
			paths: library.paths.map((p) => p.path),
		};
		const result = await triggerLibraryScan(data, buildLibraryScanDedupeKey(library.id));

		recordUpdateAudit(librariesLog.logger, {
			resourceType: "library_scan",
			resourceId: library.id,
			after: { operationId: result.operationId, paths: data.paths },
			context,
		});

		return result;
	});
}

/** Queues a scan of every library in order. The library-scan worker runs one scan at a time, so they run one after another. */
export async function scanAllLibraries(context?: AdminAuditContext) {
	return await runSafely(librariesLog, "scanAll", async () => {
		const libraryIds = await librariesRepository.findAllIds();
		const queued: Array<{ libraryId: string; operationId: string }> = [];
		for (const libraryId of libraryIds) {
			const result = await scanLibrary(libraryId, context);
			queued.push({ libraryId, operationId: result.operationId });
		}

		return { queued };
	});
}

/** Cancels the queued and running scans of a library: its whole-library scan, its path scans and their catch-up passes. */
export async function cancelLibraryScans(libraryId: string, context?: AdminAuditContext) {
	return await runSafely(librariesLog, "cancelScans", async () => {
		const [library, { workerService }] = await Promise.all([
			getLibraryForScan(libraryId, { fields: "id,paths.id" }),
			import("@/workers/worker.service"),
		]);

		const scanKeys = [
			buildLibraryScanDedupeKey(library.id),
			...library.paths.map((path) => buildLibraryScanDedupeKey(library.id, path.id)),
		];
		const dedupeKeys = scanKeys.flatMap((key) => [key, `${key}${LIBRARY_SCAN_CATCH_UP_SUFFIX}`]);
		const active = await workerService.findActiveItems(LIBRARY_SCAN_WORKER_ID, dedupeKeys);
		const operationIds = [...new Set(active.map((item) => item.operationId).filter((id): id is string => typeof id === "string"))];

		let cancelled = 0;
		for (const operationId of operationIds) {
			if (await workerService.cancelOperation(operationId)) cancelled++;
		}

		recordUpdateAudit(librariesLog.logger, {
			resourceType: "library_scan",
			resourceId: library.id,
			after: { cancelled, operationIds },
			context,
		});

		return { cancelled };
	});
}

export async function scanLibraryPath(libraryId: string, pathId: string, context?: AdminAuditContext, changedPaths?: string[]) {
	return await runSafely(librariesLog, "scanPath", async () => {
		const library = await getLibraryForScan(libraryId, { fields: "id,paths.id,paths.path,paths.isActive" });

		const path = library.paths.find((item) => item.id === pathId && item.isActive);
		assertFound(path, "Library path", pathId);

		const hasChanges = changedPaths !== undefined && changedPaths.length > 0;
		const result = await triggerLibraryScan(
			{ libraryId: library.id, paths: [path.path], pathId: path.id, ...(hasChanges ? { changedPaths } : {}) },
			buildLibraryScanDedupeKey(library.id, path.id),
		);

		recordUpdateAudit(librariesLog.logger, {
			resourceType: "library_scan",
			resourceId: `${library.id}:${path.id}`,
			after: { operationId: result.operationId, pathId: path.id, path: path.path },
			context,
		});

		return result;
	});
}

/** Each library's queued or running scan. A running scan is reported in place of a queued one for the same library. */
export async function getScanProgress(): Promise<{ data: ActiveLibraryScan[] }> {
	return await runSafely(librariesLog, "getScanProgress", async () => {
		const byLibrary = new Map<string, ActiveLibraryScan>();
		for (const scan of await workerOperationRepository.findActiveLibraryScans()) {
			const current = byLibrary.get(scan.libraryId);
			if (!current || (current.status === "pending" && scan.status === "running")) byLibrary.set(scan.libraryId, scan);
		}

		return { data: [...byLibrary.values()] };
	});
}
