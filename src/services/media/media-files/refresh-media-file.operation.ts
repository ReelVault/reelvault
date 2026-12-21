import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import type { EnqueueManyOptions } from "@/repositories/workers/worker-jobs/intake.repository";
import type { ActiveWorkerItem } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { metadataRefreshCoordinator } from "@/services/catalog/metadata/refresh/metadata-refresh.coordinator";
import { DomainError, toDomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import type { TaskSchedulingOptions } from "@/utils/safe-execute/task-context.types";
import { enqueueMediaFileTechnicalRefresh } from "@/workers/definitions/media/media-file-technical-refresh.worker";
import { enqueueMetadataRefresh, refreshMetadataTask } from "@/workers/definitions/metadata/metadata-refresh.worker";
import { assertOperationCompatibility } from "@/workers/utils/operation-compat.guard";
import { workerService } from "@/workers/worker.service";

export interface MediaFileRefreshOperationDependencies {
	findById(mediaFileId: string): Promise<{ id: string; metadataId: string } | undefined>;
	findActive(workerId: string, dedupeKey: string): Promise<ActiveWorkerItem | undefined>;
	scheduleTechnical(mediaFileId: string, options: TaskSchedulingOptions, intakeOptions?: EnqueueManyOptions): Promise<ActiveWorkerItem>;
	scheduleMetadata(
		data: { metadataId: string; trigger?: "scan" | "scheduled" | "bulk" },
		options: TaskSchedulingOptions,
		intakeOptions?: EnqueueManyOptions,
	): Promise<ActiveWorkerItem>;
	/** Records a full refresh behind the active metadata job reused below, so its scope is not dropped by the reuse. */
	primeMetadata?(metadataId: string): void;
}

const defaultDependencies: MediaFileRefreshOperationDependencies = {
	findById: async (mediaFileId) => await mediaRepository.findIdentity(mediaFileId),
	findActive: (workerId, dedupeKey) => workerService.findActiveItem(workerId, dedupeKey),
	scheduleTechnical: enqueueMediaFileTechnicalRefresh,
	scheduleMetadata: (data, options, intakeOptions) => enqueueMetadataRefresh(data, options, intakeOptions),
	primeMetadata: (metadataId) => {
		metadataRefreshCoordinator.prime(metadataId, "all", (scope) => refreshMetadataTask({ metadataId, scope, trigger: "scan" }), "refresh");
	},
};

export class MediaFileRefreshService {
	readonly serviceName = "MediaFileRefreshService";
	readonly logger = createLogger("MediaFileRefreshService");

	private readonly dependencies: MediaFileRefreshOperationDependencies;

	constructor(dependencies: MediaFileRefreshOperationDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async queue(
		mediaFileId: string,
		options: TaskSchedulingOptions = {},
		knownMetadataId?: string,
		intakeOptions?: EnqueueManyOptions,
	): Promise<{ technicalTask: ActiveWorkerItem; metadataTask: ActiveWorkerItem }> {
		return await runSafely(
			this,
			"queue",
			async () => {
				const metadataId = knownMetadataId ?? (await this.dependencies.findById(mediaFileId))?.metadataId;
				if (!metadataId) {
					throw new DomainError("not_found", `Media file not found: ${mediaFileId}`, { code: "media_file.not_found" });
				}

				const activeTechnical = await this.dependencies.findActive("media-file-technical-refresh", mediaFileId);
				assertOperationCompatibility(activeTechnical ? [activeTechnical] : [], options.operationId, "technical media refresh");
				const technicalTask = activeTechnical ?? (await this.dependencies.scheduleTechnical(mediaFileId, options, intakeOptions));

				// A metadata refresh already running (under any operation) is reused:
				// the caller's refresh still needs the technical part, but scheduling a
				// duplicate metadata refresh would conflict with the active operation.
				const activeMetadata = await this.dependencies.findActive("metadata-refresh", metadataId);
				if (activeMetadata) this.dependencies.primeMetadata?.(metadataId);

				const metadataTask =
					activeMetadata ??
					(await this.dependencies.scheduleMetadata(
						{ metadataId, trigger: "scan" },
						{
							...options,
							dependsOnTaskIds: [technicalTask.id],
						},
						intakeOptions,
					));

				return { technicalTask, metadataTask };
			},
			{
				customThrow: (error) => toDomainError(error, `Media file refresh orchestration failed: ${mediaFileId}`, "media.refresh_failed"),
				logContext: { mediaFileId, operationId: options.operationId },
			},
		);
	}
}

export const mediaFileRefreshService = new MediaFileRefreshService();
