import { resolve } from "node:path";

import type { ErrorCode } from "@reelvault/sdk/common";

import { DomainError } from "@/utils/errors/domain.errors";
import { isNonEmptyString, isRecord } from "@/utils/types/type.utils";

import {
	USER_DATA_ADOPTION_FORMAT,
	USER_DATA_ADOPTION_FORMAT_VERSION,
	type UserDataAdoptionManifest,
	type UserDataOwnerMapping,
} from "./user-data-adoption.types";

function invalid(code: ErrorCode): never {
	throw new DomainError("validation", "User data adoption manifest is invalid", { code });
}

function parseOwners(value: unknown): UserDataOwnerMapping[] {
	if (!Array.isArray(value) || value.length === 0) invalid("user_adoption.manifest_owners");
	return value.map((entry) => {
		if (!(isRecord(entry) && isNonEmptyString(entry.sourceUserId) && isNonEmptyString(entry.targetUserId))) {
			invalid("user_adoption.manifest_owner");
		}
		if (!Array.isArray(entry.profiles)) invalid("user_adoption.manifest_profiles");
		const profiles = entry.profiles.map((profile) => {
			if (!(isRecord(profile) && isNonEmptyString(profile.sourceProfileId) && isNonEmptyString(profile.targetProfileId))) {
				invalid("user_adoption.manifest_profile");
			}
			return { sourceProfileId: profile.sourceProfileId, targetProfileId: profile.targetProfileId };
		});
		return { sourceUserId: entry.sourceUserId, targetUserId: entry.targetUserId, profiles };
	});
}

/** Strict, versioned manifest: unknown keys or a wrong version are refused, never guessed around. */
export function parseAdoptionManifest(raw: string): UserDataAdoptionManifest {
	let decoded: unknown;
	try {
		decoded = JSON.parse(raw);
	} catch {
		invalid("user_adoption.manifest_malformed");
	}
	if (!isRecord(decoded)) invalid("user_adoption.manifest_malformed");
	if (decoded.format !== USER_DATA_ADOPTION_FORMAT || decoded.formatVersion !== USER_DATA_ADOPTION_FORMAT_VERSION) {
		invalid("user_adoption.manifest_version");
	}
	if (!isNonEmptyString(decoded.sourceBackup)) invalid("user_adoption.manifest_source");
	const pathRemap = decoded.pathRemap === undefined ? undefined : parsePathRemap(decoded.pathRemap);

	return {
		format: USER_DATA_ADOPTION_FORMAT,
		formatVersion: USER_DATA_ADOPTION_FORMAT_VERSION,
		sourceBackup: resolve(decoded.sourceBackup),
		owners: parseOwners(decoded.owners),
		...(pathRemap ? { pathRemap } : {}),
	};
}

function parsePathRemap(value: unknown): Array<{ from: string; to: string }> {
	if (!Array.isArray(value)) invalid("user_adoption.manifest_path_remap");
	return value.map((entry) => {
		if (!(isRecord(entry) && isNonEmptyString(entry.from) && isNonEmptyString(entry.to))) {
			invalid("user_adoption.manifest_path_remap");
		}
		return { from: entry.from, to: entry.to };
	});
}
