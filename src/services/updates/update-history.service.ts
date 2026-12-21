import type { AdminUpdateHistoryEntry, AdminUpdateHistoryPage } from "@reelvault/sdk/common";

import { createPageResponse, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import {
	type UpdateHistoryOutcome,
	type UpdateHistoryRepository,
	updateHistoryRepository,
	type UpdateHistoryStart,
} from "@/repositories/updates/update-history.repository";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

type UpdateHistoryRow = Awaited<ReturnType<UpdateHistoryRepository["findPage"]>>["data"][number];

/** The shared entry plus the server's additive backup link (the SDK type gains the field in the next contract bump). */
export type UpdateHistoryEntry = AdminUpdateHistoryEntry & { backupFileName: string | null };

type UpdateHistoryPage = Omit<AdminUpdateHistoryPage, "data"> & { data: UpdateHistoryEntry[] };

const INTERRUPTED_MESSAGE = "Interrupted before it finished";

function toHistoryEntry(row: UpdateHistoryRow): UpdateHistoryEntry {
	return {
		id: row.id,
		action: row.action,
		target: row.target,
		status: row.status,
		fromVersion: row.fromVersion,
		toVersion: row.toVersion,
		errorMessage: row.errorMessage,
		actorUserId: row.actorUserId,
		backupFileName: row.backupFileName ?? null,
		startedAt: row.startedAt.toISOString(),
		finishedAt: row.finishedAt?.toISOString() ?? null,
	};
}

/**
 * Records every install and rollback run. Writes never throw: a failed history
 * write must not change the outcome of the update it describes.
 */
export class UpdateHistoryService {
	readonly serviceName = "UpdateHistoryService";
	readonly logger = createLogger("UpdateHistoryService");

	/** Opens a run and returns its id, or null when the run could not be recorded. */
	async begin(run: UpdateHistoryStart): Promise<string | null> {
		try {
			return await updateHistoryRepository.insert(run, new Date());
		} catch (error) {
			this.logger.warn("Could not record the update run", { error });

			return null;
		}
	}

	async succeed(id: string | null): Promise<void> {
		await this.finish(id, { status: "succeeded", errorMessage: null, finishedAt: new Date() });
	}

	async fail(id: string | null, errorMessage: string): Promise<void> {
		await this.finish(id, { status: "failed", errorMessage, finishedAt: new Date() });
	}

	/** Links the pre-update database backup to the run; best-effort like every history write. */
	async recordBackup(id: string | null, backupFileName: string): Promise<void> {
		if (!id) return;

		try {
			await updateHistoryRepository.setBackupFileName(id, backupFileName);
		} catch (error) {
			this.logger.warn("Could not link the pre-update backup to the update run", { error });
		}
	}

	/** An install stopped before it replaced any file. It is not a failure, so no failure is recorded. */
	async cancel(id: string | null): Promise<void> {
		await this.finish(id, { status: "cancelled", errorMessage: null, finishedAt: new Date() });
	}

	/**
	 * Settles runs still marked as running when the server starts. A server run
	 * succeeded when this process runs the version it installed; that can only be
	 * known after the restart, so server runs stay open until then. Any other run
	 * left open was cut short.
	 */
	async settleRunsAfterStart(runningServerVersion: string): Promise<void> {
		try {
			const finishedAt = new Date();
			const running = await updateHistoryRepository.findRunning();
			// A rollback that brought the running version back means an earlier install of the
			// version rolled away from had in fact succeeded, even if its restart never settled.
			const rolledBackFrom = new Set(
				running
					.filter((run) => run.action === "rollback" && run.target === "server" && run.toVersion === runningServerVersion)
					.map((run) => run.fromVersion)
					.filter((version): version is string => version !== null),
			);
			for (const run of running) {
				const succeeded = run.target === "server" && (run.toVersion === runningServerVersion || rolledBackFrom.has(run.toVersion));
				// Each run is closed on its own: one failed write must not leave the runs after it open.
				await this.finish(run.id, {
					status: succeeded ? "succeeded" : "failed",
					errorMessage: succeeded ? null : INTERRUPTED_MESSAGE,
					finishedAt,
				});
			}
		} catch (error) {
			this.logger.warn("Could not settle the update runs left open", { error });
		}
	}

	async list(query: { page?: number | undefined; limit?: number | undefined }): Promise<UpdateHistoryPage> {
		return await runSafely(this, "list", async () => {
			const pagination = resolvePageParams(query, { defaultLimit: 20 });
			const result = await updateHistoryRepository.findPage({ limit: pagination.limit, offset: pagination.offset });

			return {
				...createPageResponse({ total: result.total, pagination }),
				data: result.data.map(toHistoryEntry),
			};
		});
	}

	private async finish(id: string | null, outcome: UpdateHistoryOutcome): Promise<void> {
		if (!id) return;

		try {
			await updateHistoryRepository.finish(id, outcome);
		} catch (error) {
			this.logger.warn("Could not record the update outcome", { error });
		}
	}
}

export const updateHistoryService = new UpdateHistoryService();
