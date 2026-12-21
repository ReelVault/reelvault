import { join } from "node:path";

import { env } from "@/config/env.config";
import { writeFileAtomic } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { isNonEmptyString, isRecord } from "@/utils/types/type.utils";

export const SETTINGS_RESET_NOTICE_FILE_NAME = "settings-reset-notice.json";
const logger = createLogger("SettingsResetNotice");

export interface SettingsResetNotice {
	readonly resetKeys: string[];
	readonly detectedAt: string;
}

interface StoredSettingsResetNotice {
	readonly resetKeys: string[];
	readonly acknowledgedKeys: string[];
	readonly detectedAt: string;
}

export function settingsResetNoticePath(rootDir: string = env.ROOT_DIR): string {
	return join(rootDir, SETTINGS_RESET_NOTICE_FILE_NAME);
}

function uniqueSorted(keys: readonly string[]): string[] {
	return [...new Set(keys)].toSorted();
}

function isStoredNotice(value: unknown): value is StoredSettingsResetNotice {
	if (!(isRecord(value) && isNonEmptyString(value.detectedAt))) return false;
	if (!(Array.isArray(value.resetKeys) && Array.isArray(value.acknowledgedKeys))) return false;

	return (
		value.resetKeys.every((key) => typeof key === "string" && key.length > 0) &&
		value.acknowledgedKeys.every((key) => typeof key === "string" && key.length > 0)
	);
}

async function readRecord(rootDir: string): Promise<StoredSettingsResetNotice | null> {
	const parsed = safeParseJson(
		await Bun.file(settingsResetNoticePath(rootDir))
			.text()
			.catch(() => null),
	);

	return isStoredNotice(parsed) ? parsed : null;
}

async function writeRecord(record: StoredSettingsResetNotice, rootDir: string): Promise<void> {
	await writeFileAtomic(settingsResetNoticePath(rootDir), `${JSON.stringify(record)}\n`, { durable: true, chmod: 0o600 });
}

/**
 * Persists one admin notice naming settings an older parser ignored or reset to their defaults after a rollback.
 * Already acknowledged keys are remembered so restarts do not recreate the same notice; new reset keys still show.
 */
export async function recordSettingsResetNotice(keys: readonly string[], rootDir: string = env.ROOT_DIR): Promise<void> {
	if (keys.length === 0) return;
	try {
		const existing = await readRecord(rootDir);
		const acknowledged = new Set(existing?.acknowledgedKeys ?? []);
		const pending = uniqueSorted([...(existing?.resetKeys ?? []), ...keys.filter((key) => !acknowledged.has(key))]);
		if (pending.length === 0) return;
		await writeRecord(
			{
				resetKeys: pending,
				acknowledgedKeys: existing?.acknowledgedKeys ?? [],
				detectedAt: new Date().toISOString(),
			},
			rootDir,
		);
	} catch (error) {
		logger.warn("Could not persist the settings reset notice", { error });
	}
}

export async function readSettingsResetNotice(rootDir: string = env.ROOT_DIR): Promise<SettingsResetNotice | null> {
	const record = await readRecord(rootDir);
	if (!record || record.resetKeys.length === 0) return null;

	return { resetKeys: record.resetKeys, detectedAt: record.detectedAt };
}

/** Marks the pending keys acknowledged; returns false when there was no notice to acknowledge. */
export async function acknowledgeSettingsResetNotice(rootDir: string = env.ROOT_DIR): Promise<boolean> {
	const record = await readRecord(rootDir);
	if (!record || record.resetKeys.length === 0) return false;
	const acknowledgedKeys = uniqueSorted([...record.acknowledgedKeys, ...record.resetKeys]);
	await writeRecord({ resetKeys: [], acknowledgedKeys, detectedAt: record.detectedAt }, rootDir);

	return true;
}
