import type { MaintenanceAction, MaintenanceStatus } from "@reelvault/sdk/common";

import { realtimeService } from "@/modules/realtime/realtime.service";
import { MemoryCache } from "@/utils/cache/memory.cache";

const STATUS_TTL_MS = 15 * 60_000;

/** Poll fallback for admins who reconnect after the realtime frame was sent. */
const statuses = new MemoryCache<MaintenanceStatus>({
	ttlMs: -1,
	maxSize: 128,
	name: "maintenanceProgress",
	expiresAt: (status) => Date.parse(status.at) + STATUS_TTL_MS,
});

export interface PublishProgressInput {
	readonly operationId: string;
	readonly action: MaintenanceAction;
	readonly stage: string;
	readonly target?: "server" | "web";
	readonly percent?: number;
	readonly message?: string;
	readonly completed?: boolean;
	readonly failed?: boolean;
}

/** Admin-only realtime event plus a bounded status map; never exposes paths or secrets. */
export function publishMaintenanceProgress(input: PublishProgressInput): MaintenanceStatus {
	const status: MaintenanceStatus = {
		operationId: input.operationId,
		action: input.action,
		stage: input.stage,
		...(input.target ? { target: input.target } : {}),
		...(input.percent === undefined ? {} : { percent: input.percent }),
		...(input.message ? { message: input.message } : {}),
		at: new Date().toISOString(),
		completed: input.completed === true,
		failed: input.failed === true,
	};
	statuses.set(input.operationId, status);
	realtimeService.broadcastToAdmins("maintenance:progress", status);

	return status;
}

export function getMaintenanceStatus(operationId: string): MaintenanceStatus | undefined {
	return statuses.get(operationId) ?? undefined;
}

/** Test seam for isolation between cases. */
export function clearMaintenanceProgress(): void {
	for (const key of statuses.keys()) statuses.delete(key);
}
