import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { playbackRepository } from "@/repositories/playback/playback.repository";
import { playlistItemsRepository } from "@/repositories/playlists/playlist-items.repository";
import { playlistsRepository } from "@/repositories/playlists/playlists.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { profileStreamPrefsRepository } from "@/repositories/users/profiles/profile-stream-prefs.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { userRatingsRepository } from "@/repositories/users/user-ratings.repository";
import { watchedHistoryRepository } from "@/repositories/users/watched-history/watched-history.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import { invalidateProfileCaches } from "@/services/users/profiles/cache-invalidation.cache";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { isNullish } from "@/utils/types/type.utils";

import { planUserDataAdoption as buildUserDataAdoptionPlan } from "./user-data-adoption.planner";
import { ADOPTION_CODES, type AdoptionPlan, type PreparedAdoptionRow, type UserDataAdoptionManifest } from "./user-data-adoption.types";

const adoptionLog = createLogger("UserDataAdoptionService");

/** Stable audit code for an applied manifest; a preview records nothing. */
const ADOPTION_AUDIT_CODE = "user_adoption.applied";

type RowValues = PreparedAdoptionRow["values"];

export interface AdoptUserDataOptions {
	readonly manifest: UserDataAdoptionManifest;
	/** A preview builds the plan but writes no row and records no audit. */
	readonly dryRun?: boolean | undefined;
	/** The administrator running the CLI, flattened into the audit entry. */
	readonly actorUserId?: string | undefined;
}

export interface UserDataAdoptionResult {
	readonly plan: AdoptionPlan;
	readonly applied: number;
	readonly skipped: number;
	readonly conflicts: number;
}

function invalidValue(key: string): DomainError {
	return new DomainError("validation", `Adoption row has an invalid ${key}`, {
		// The item codes in the report are not server error codes; a thrown failure
		// carries a catalogued manifest code instead.
		code: "user_adoption.manifest_malformed",
		params: { key },
	});
}

function requiredString(values: RowValues, key: string): string {
	const value = values[key];
	if (typeof value !== "string" || value.length === 0) throw invalidValue(key);

	return value;
}

function optionalString(values: RowValues, key: string): string | null | undefined {
	const value = values[key];
	if (isNullish(value) || typeof value === "string") return value;

	throw invalidValue(key);
}

function requiredNumber(values: RowValues, key: string): number {
	const value = values[key];
	if (typeof value !== "number" || !Number.isFinite(value)) throw invalidValue(key);

	return value;
}

function optionalNumber(values: RowValues, key: string): number | null | undefined {
	const value = values[key];
	if (isNullish(value) || (typeof value === "number" && Number.isFinite(value))) return value;

	throw invalidValue(key);
}

function optionalDate(values: RowValues, key: string): Date | null {
	const value = values[key];
	if (isNullish(value)) return null;
	if (value instanceof Date) return value;
	if (typeof value === "string" || typeof value === "number") {
		const date = new Date(value);
		if (!Number.isNaN(date.getTime())) return date;
	}

	throw invalidValue(key);
}

function requiredBoolean(values: RowValues, key: string): boolean {
	const value = values[key];
	if (typeof value !== "boolean") throw invalidValue(key);

	return value;
}

function requiredDate(values: RowValues, key: string): Date {
	const value = values[key];
	if (value instanceof Date) return value;
	if (typeof value === "string" || typeof value === "number") {
		const date = new Date(value);
		if (!Number.isNaN(date.getTime())) return date;
	}

	throw invalidValue(key);
}

/** The planner resolves media paths; both repository families call this key a file id. */
function fileId(values: RowValues): string {
	const value = isNullish(values.fileId) ? values.mediaFileId : values.fileId;
	if (typeof value !== "string" || value.length === 0) throw invalidValue("fileId");

	return value;
}

function countItems(plan: AdoptionPlan): Omit<UserDataAdoptionResult, "plan"> {
	const counts = { applied: 0, skipped: 0, conflicts: 0 };
	for (const item of plan.items) {
		if (item.status === "adopted") counts.applied++;
		if (item.status === "skipped") counts.skipped++;
		if (item.status === "conflict") counts.conflicts++;
	}

	return counts;
}

function conflictKeys(plan: AdoptionPlan): Set<string> {
	const keys = new Set<string>();
	for (const item of plan.items) {
		if (item.status === "conflict") keys.add(`${item.kind}:${item.sourceId}`);
	}

	return keys;
}

function groupByProfile(rows: readonly PreparedAdoptionRow[]): Map<string, PreparedAdoptionRow[]> {
	const grouped = new Map<string, PreparedAdoptionRow[]>();
	for (const row of rows) {
		const profileRows = grouped.get(row.targetProfileId);
		if (profileRows) profileRows.push(row);
		else grouped.set(row.targetProfileId, [row]);
	}

	return grouped;
}

function mappedOwnerId(manifest: UserDataAdoptionManifest, profileId: string): string | undefined {
	for (const owner of manifest.owners) {
		if (owner.profiles.some((pair) => pair.targetProfileId === profileId)) return owner.targetUserId;
	}

	return undefined;
}

/** A prepared row is never trusted on its own: the manifest must map the target profile to its user. */
async function assertOwnedTarget(manifest: UserDataAdoptionManifest, profileId: string): Promise<void> {
	const ownerId = mappedOwnerId(manifest, profileId);
	if (isNullish(ownerId))
		throw new DomainError("forbidden", `Target profile ${profileId} has no owner mapping`, {
			code: "user_adoption.manifest_owner",
			params: { profileId },
		});

	const profile = await profilesRepository.findByUserAndId(ownerId, profileId);
	if (!profile)
		throw new DomainError("forbidden", `Target profile ${profileId} is not owned by ${ownerId}`, {
			code: "user_adoption.manifest_owner",
			params: { profileId, userId: ownerId },
		});
}

/** All writes of one kind go through the repository that owns the table. */
async function writeRow(row: PreparedAdoptionRow, tx: DatabaseTransaction): Promise<void> {
	const profileId = row.targetProfileId;
	switch (row.kind) {
		case "rating":
			await userRatingsRepository.upsert({
				profileId,
				metadataId: requiredString(row.values, "metadataId"),
				rating: requiredNumber(row.values, "rating"),
				tx,
			});
			return;
		case "watchlist": {
			// Adopted watchlist titles land on the target profile's system default list.
			const playlist = await playlistsRepository.ensureDefaultForProfile(profileId, tx);
			await playlistItemsRepository.insertManyIgnoringDuplicates(
				[
					{
						playlistId: playlist.id,
						metadataId: requiredString(row.values, "metadataId"),
						position: await playlistItemsRepository.nextPosition(playlist.id, tx),
						addedAt: new Date(),
					},
				],
				tx,
			);
			return;
		}
		case "history": {
			const now = new Date();
			await watchedHistoryRepository.insertAdoptedViewing(
				{
					id: Bun.randomUUIDv7(),
					profileId,
					mediaFileId: fileId(row.values),
					durationWatched: requiredNumber(row.values, "durationWatched"),
					isFullWatch: requiredBoolean(row.values, "isFullWatch"),
					isManual: requiredBoolean(row.values, "isManual"),
					watchedAt: requiredDate(row.values, "watchedAt"),
					createdAt: now,
					updatedAt: now,
				},
				tx,
			);
			return;
		}
		case "progress": {
			const now = new Date();
			await playbackRepository.upsertAdoptedProgress({
				id: Bun.randomUUIDv7(),
				profileId,
				fileId: fileId(row.values),
				position: requiredNumber(row.values, "position"),
				duration: requiredNumber(row.values, "duration"),
				completed: requiredBoolean(row.values, "completed"),
				audioStreamIndex: optionalNumber(row.values, "audioStreamIndex") ?? null,
				subtitleId: optionalString(row.values, "subtitleId") ?? null,
				dismissedAt: optionalDate(row.values, "dismissedAt"),
				createdAt: now,
				updatedAt: now,
				tx,
			});
			return;
		}
		case "stream-prefs":
			await profileStreamPrefsRepository.upsert(
				{
					profileId,
					metadataId: requiredString(row.values, "metadataId"),
					audioLanguage: optionalString(row.values, "audioLanguage"),
					subtitleLanguage: optionalString(row.values, "subtitleLanguage"),
				},
				tx,
			);
			return;
		case "preference-blob":
			await profilePreferencesRepository.adoptOverrides({
				profileId,
				entries: [{ key: requiredString(row.values, "key"), value: requiredString(row.values, "value") }],
				tx,
			});
			return;
		default:
			throw new DomainError("validation", "Unsupported adoption row kind", { code: ADOPTION_CODES.unsupported });
	}
}

async function applyProfile({
	manifest,
	profileId,
	rows,
	conflicts,
}: {
	manifest: UserDataAdoptionManifest;
	profileId: string;
	rows: readonly PreparedAdoptionRow[];
	conflicts: ReadonlySet<string>;
}): Promise<void> {
	// awaits: sequential — ownership is verified before the profile's first write
	await assertOwnedTarget(manifest, profileId);
	await databaseFactory.transaction(async (tx) => {
		for (const row of rows) {
			if (conflicts.has(`${row.kind}:${row.sourceId}`)) continue;
			await writeRow(row, tx);
		}
	});
	// A failed transaction threw above, so this runs once and only after the commit.
	invalidateProfileCaches(profileId, "full");
}

/**
 * Applies a validated adoption manifest through the owning repositories. A preview returns the
 * planner's plan untouched; a real run commits one transaction per target profile and audits once.
 */
export async function adoptUserData({ manifest, dryRun = false, actorUserId }: AdoptUserDataOptions): Promise<UserDataAdoptionResult> {
	const { plan, rows } = await buildUserDataAdoptionPlan(manifest);
	const counts = countItems(plan);
	if (dryRun) return { plan, ...counts };

	const conflicts = conflictKeys(plan);
	for (const [profileId, profileRows] of groupByProfile(rows)) {
		await applyProfile({ manifest, profileId, rows: profileRows, conflicts });
	}

	recordAuditSafe(
		{
			action: "create",
			resourceType: "user_data_adoption",
			resourceId: manifest.sourceBackup,
			summary: ADOPTION_AUDIT_CODE,
			after: { code: ADOPTION_AUDIT_CODE, sourceBackup: manifest.sourceBackup, actorUserId, ...counts },
			context: { actorUserId },
		},
		adoptionLog,
	);

	return { plan, ...counts };
}
