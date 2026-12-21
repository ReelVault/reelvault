import { join } from "node:path";

import { env } from "@/config/env.config";
import { deleteFile, writeFileAtomic } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { isFiniteNumber, isNonEmptyString, isRecord } from "@/utils/types/type.utils";

import type { RestoreMarkerNotice } from "./database-restore.marker.utils";

/** Terminal outcome of the last restore, written once the restarted server consumed its marker. */
export const RESTORE_RESULT_FILE_NAME = "database-restore-result.json";
const logger = createLogger("RestoreResult");

export interface RestoreResultNotice {
	readonly fileName: string;
	readonly outcome: "completed" | "failed";
	readonly reverted: boolean;
	/** The pre-restore safety copy was refused as corrupt: distinct from a revert nobody asked for. */
	readonly revertFailed: boolean;
	readonly fingerprintMismatch: boolean;
	readonly operationId: string;
	readonly preRestoreBackup: string | null;
	readonly completedAt: string;
	readonly durationMs: number | null;
	readonly acknowledged: boolean;
}

export function restoreResultPath(rootDir: string = env.ROOT_DIR): string {
	return join(rootDir, RESTORE_RESULT_FILE_NAME);
}

/** What the file may hold: a result written before `revertFailed` existed lacks it. */
type StoredRestoreResultNotice = Omit<RestoreResultNotice, "revertFailed"> & { revertFailed?: boolean | undefined };

function isRestoreResultNotice(value: unknown): value is StoredRestoreResultNotice {
	if (!isRecord(value)) return false;

	return (
		isNonEmptyString(value.fileName) &&
		(value.outcome === "completed" || value.outcome === "failed") &&
		typeof value.reverted === "boolean" &&
		// Written by this version only: a result file from before the field stays readable, as no refusal.
		(value.revertFailed === undefined || typeof value.revertFailed === "boolean") &&
		typeof value.fingerprintMismatch === "boolean" &&
		typeof value.operationId === "string" &&
		(value.preRestoreBackup === null || isNonEmptyString(value.preRestoreBackup)) &&
		isNonEmptyString(value.completedAt) &&
		(value.durationMs === null || (isFiniteNumber(value.durationMs) && value.durationMs >= 0)) &&
		typeof value.acknowledged === "boolean"
	);
}

async function writeRecord(record: RestoreResultNotice, rootDir: string): Promise<void> {
	await writeFileAtomic(restoreResultPath(rootDir), `${JSON.stringify(record)}\n`, { durable: true, chmod: 0o600 });
}

/** Persists the boot-time terminal notice for the admin page; a failure never blocks boot. */
export async function persistRestoreResult(notice: RestoreMarkerNotice, rootDir: string = env.ROOT_DIR): Promise<void> {
	const record: RestoreResultNotice = {
		fileName: notice.fileName,
		outcome: notice.outcome,
		reverted: notice.reverted,
		revertFailed: notice.revertFailed === true,
		fingerprintMismatch: notice.fingerprintMismatch,
		operationId: notice.operationId,
		preRestoreBackup: notice.preRestoreBackup,
		completedAt: new Date().toISOString(),
		durationMs: notice.durationMs,
		acknowledged: false,
	};
	try {
		await writeRecord(record, rootDir);
	} catch (error) {
		logger.warn("Could not persist the database restore result", { error });
	}
}

async function readRecord(rootDir: string): Promise<RestoreResultNotice | null> {
	const parsed = safeParseJson(
		await Bun.file(restoreResultPath(rootDir))
			.text()
			.catch(() => null),
	);
	if (!isRestoreResultNotice(parsed)) return null;

	// A result from before the field existed carries no refusal.
	return { ...parsed, revertFailed: parsed.revertFailed ?? false };
}

/** The one-time notice for the admin page, or null once acknowledged or absent. */
export async function readUnacknowledgedRestoreResult(rootDir: string = env.ROOT_DIR): Promise<RestoreResultNotice | null> {
	const record = await readRecord(rootDir);

	return record && !record.acknowledged ? record : null;
}

/** The latest restore result regardless of acknowledgement, for the admin status data. */
export async function readLastRestoreResult(rootDir: string = env.ROOT_DIR): Promise<RestoreResultNotice | null> {
	return await readRecord(rootDir);
}

/** Marks the notice as shown; `false` when there was none to acknowledge. */
export async function acknowledgeRestoreResult(rootDir: string = env.ROOT_DIR): Promise<boolean> {
	const record = await readRecord(rootDir);
	if (!record) return false;
	if (!record.acknowledged) await writeRecord({ ...record, acknowledged: true }, rootDir);

	return true;
}

/** Test/CLI helper: removes the persisted result file. */
export async function clearRestoreResult(rootDir: string = env.ROOT_DIR): Promise<boolean> {
	return await deleteFile(restoreResultPath(rootDir));
}
