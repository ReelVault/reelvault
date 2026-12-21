import type { ErrorCode } from "@reelvault/sdk/common";

import type { BackupTargetStatus } from "./backup-targets.types";

interface StoredStatus {
	lastSuccessAt: string | null;
	lastFailureAt: string | null;
	lastErrorCode: ErrorCode | null;
}

/** Process-local outcomes, like the backup worker's heartbeat: no migration, no extra table. */
const statuses = new Map<string, StoredStatus>();

function statusFor(id: string): StoredStatus {
	let status = statuses.get(id);
	if (!status) {
		status = { lastSuccessAt: null, lastFailureAt: null, lastErrorCode: null };
		statuses.set(id, status);
	}

	return status;
}

export function recordTargetSuccess(id: string, at = new Date()): void {
	const status = statusFor(id);
	status.lastSuccessAt = at.toISOString();
	status.lastFailureAt = null;
	status.lastErrorCode = null;
}

export function recordTargetFailure(id: string, code: ErrorCode, at = new Date()): void {
	const status = statusFor(id);
	status.lastFailureAt = at.toISOString();
	status.lastErrorCode = code;
}

/** Forgets statuses of removed targets so the map stays bounded by the configured list. */
export function pruneTargetStatuses(ids: readonly string[]): void {
	const configured = new Set(ids);
	for (const id of statuses.keys()) {
		if (!configured.has(id)) statuses.delete(id);
	}
}

export function getTargetStatus(id: string, now = new Date()): BackupTargetStatus {
	const status = statuses.get(id);
	if (!status) return { lastSuccessAt: null, lastFailureAt: null, lastErrorCode: null, ageMs: null };

	return {
		...status,
		ageMs: status.lastSuccessAt === null ? null : Math.max(0, now.getTime() - Date.parse(status.lastSuccessAt)),
	};
}
