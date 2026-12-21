// blocks: ok-file — reads the small update-check state file
import { readFileSync } from "node:fs";

import type { AdminUpdateRelease } from "@reelvault/sdk/common";

import { writeFileAtomic } from "@/utils/filesystem/file.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { isRecord } from "@/utils/types/type.utils";

/**
 * The release check's last known result, persisted so a restart does not blank
 * the update page while GitHub is unreachable. Derived availability flags are
 * recomputed from the running versions and are not stored.
 */
export interface PersistedUpdateCheckState {
	serverLatest: AdminUpdateRelease | null;
	webLatest: AdminUpdateRelease | null;
	lastCheckedAt: string | null;
	nextCheckAt: number;
	serverLastError: string | null;
	webLastError: string | null;
}

export interface UpdateCheckStateStore {
	load(): PersistedUpdateCheckState | null;
	save(state: PersistedUpdateCheckState): Promise<void>;
}

const STORE_VERSION = 1;

function hasOptionalString(field: unknown): boolean {
	return field === null || typeof field === "string";
}

function isReleaseAsset(value: unknown): boolean {
	return isRecord(value) && typeof value.name === "string" && typeof value.url === "string" && typeof value.size === "number";
}

function isRelease(value: unknown): value is AdminUpdateRelease {
	if (!isRecord(value)) return false;

	const { version, name, url, publishedAt, notes, minServerVersion, assets } = value;

	return (
		typeof version === "string" &&
		typeof name === "string" &&
		typeof url === "string" &&
		hasOptionalString(publishedAt) &&
		hasOptionalString(notes) &&
		hasOptionalString(minServerVersion) &&
		Array.isArray(assets) &&
		assets.every((asset) => isReleaseAsset(asset))
	);
}

function parseState(value: unknown): PersistedUpdateCheckState | null {
	if (!isRecord(value) || value.version !== STORE_VERSION) return null;

	const { serverLatest, webLatest, lastCheckedAt, nextCheckAt, serverLastError, webLastError } = value;
	if (serverLatest !== null && !isRelease(serverLatest)) return null;
	if (webLatest !== null && !isRelease(webLatest)) return null;
	if (lastCheckedAt !== null && typeof lastCheckedAt !== "string") return null;
	if (typeof nextCheckAt !== "number" || !Number.isFinite(nextCheckAt)) return null;
	if (serverLastError !== null && typeof serverLastError !== "string") return null;
	if (webLastError !== null && typeof webLastError !== "string") return null;

	return { serverLatest, webLatest, lastCheckedAt, nextCheckAt, serverLastError, webLastError };
}

/** Disk store for the update check state; a malformed or unreadable file reads as "no saved state". */
export function createUpdateStateStore(path: string): UpdateCheckStateStore {
	return {
		load() {
			try {
				return parseState(safeParseJson(readFileSync(path, "utf8")));
			} catch {
				return null;
			}
		},
		async save(state) {
			await writeFileAtomic(path, JSON.stringify({ version: STORE_VERSION, ...state }, null, 2));
		},
	};
}
