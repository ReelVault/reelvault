import { isProfilePreferenceKey } from "@/config/profile-preferences.definitions";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import {
	ADOPTION_SOURCE_PAGE_SIZE,
	type AdoptionSourceCatalog,
	type AdoptionSourceOwnerEvidence,
	type AdoptionSourcePagedKind,
	type AdoptionSourceRow,
	readAdoptionSourceCatalog,
	readAdoptionSourcePage,
} from "@/repositories/admin/user-adoption/source.reader";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { playbackRepository } from "@/repositories/playback/playback.repository";
import { playlistItemsRepository } from "@/repositories/playlists/playlist-items.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { profileStreamPrefsRepository } from "@/repositories/users/profiles/profile-stream-prefs.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { userRatingsRepository } from "@/repositories/users/user-ratings.repository";
import { watchedHistoryRepository } from "@/repositories/users/watched-history/watched-history.repository";
import { inspectBackupManifest } from "@/services/admin/database/backup-manifest.utils";
import { normalizePath } from "@/utils/filesystem/path.utils";

import {
	ADOPTION_CODES,
	type AdoptionItem,
	type AdoptionPlan,
	emptyTotals,
	type PreparedAdoptionRow,
	type UserDataAdoptionManifest,
} from "./user-data-adoption.types";

export interface AdoptionPlanResult {
	readonly plan: AdoptionPlan;
	readonly rows: readonly PreparedAdoptionRow[];
}

/** Preference blob keys written by this build outside the published preference contract. */
const INTERNAL_PREFERENCE_KEYS = new Set([
	"continueWatchingPins",
	"seriesSpecialsPolicies",
	"seriesEpisodeOrders",
	"nextUpRules",
	"mediaFileSubtitleDelays",
	"seriesSubtitleDelays",
]);

const LEGACY_MANIFEST_NOTE = "legacy backup manifest";
const TRAILING_SLASHES = /\/+$/;

type MetadataTarget = { readonly id: string } | { readonly code: string };
type MediaTarget = { readonly media: { readonly id: string; readonly metadataId: string } } | { readonly code: string };

interface AdoptionResolution {
	readonly manifest: UserDataAdoptionManifest;
	readonly catalog: AdoptionSourceCatalog;
	readonly legacy: boolean;
	readonly items: AdoptionItem[];
	readonly rows: PreparedAdoptionRow[];
	readonly metadataByStableKey: Map<string, Array<{ id: string }>>;
	readonly mediaByPath: Map<string, Array<{ id: string; metadataId: string; size: number | null; sourceMtimeMs: number | null }>>;
	readonly viewings: Map<string, Array<{ mediaFileId: string; watchedAt: Date }>>;
	readonly preferenceOverrides: Map<string, Record<string, string>>;
}

function conflictItem(kind: AdoptionItem["kind"], sourceId: string, code: string): AdoptionItem {
	return { kind, sourceId, status: "conflict", code };
}

function sourceFailure(manifest: UserDataAdoptionManifest, reason: string): AdoptionPlanResult {
	return {
		plan: {
			dryRun: true,
			totals: emptyTotals(),
			items: [{ kind: "rating", sourceId: manifest.sourceBackup, status: "failed", code: ADOPTION_CODES.sourceInvalid, detail: reason }],
		},
		rows: [],
	};
}

function finish(resolution: AdoptionResolution): AdoptionPlanResult {
	const totals = emptyTotals();
	for (const item of resolution.items) totals[item.kind]++;

	return { plan: { dryRun: true, totals, items: resolution.items }, rows: resolution.rows };
}

function accept(
	resolution: AdoptionResolution,
	kind: AdoptionItem["kind"],
	sourceId: string,
	targetProfileId: string,
	values: Record<string, unknown>,
): void {
	resolution.items.push({ kind, sourceId, status: "adopted" });
	resolution.rows.push({
		kind,
		sourceId,
		targetProfileId,
		values,
		...(resolution.legacy ? { note: LEGACY_MANIFEST_NOTE } : {}),
	});
}

function isSupportedPreferenceKey(key: string): boolean {
	return isProfilePreferenceKey(key) || INTERNAL_PREFERENCE_KEYS.has(key);
}

/** Explicit prefix remaps only; the longest matching `from` wins so nested roots stay deterministic. */
function remapSourcePath(path: string, remaps: UserDataAdoptionManifest["pathRemap"]): string {
	const normalized = normalizePath(path);
	const ordered = [...(remaps ?? [])].toSorted((a, b) => normalizePath(b.from).length - normalizePath(a.from).length);

	for (const { from, to } of ordered) {
		const prefix = normalizePath(from).replace(TRAILING_SLASHES, "");
		if (prefix === "") continue;
		if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
			return `${normalizePath(to).replace(TRAILING_SLASHES, "")}${normalized.slice(prefix.length)}`;
		}
	}

	return normalized;
}

async function resolveMetadata(resolution: AdoptionResolution, sourceMetadataId: string): Promise<MetadataTarget> {
	const stableKey = resolution.catalog.metadata.get(sourceMetadataId);
	if (!stableKey) return { code: ADOPTION_CODES.metadataMissing };

	let matches = resolution.metadataByStableKey.get(stableKey);
	if (!matches) {
		matches = await metadataRepository.findByColumnIn(schema.metadata.stableKey, [stableKey]);
		resolution.metadataByStableKey.set(stableKey, matches);
	}
	if (matches.length > 1) return { code: ADOPTION_CODES.metadataConflict };
	const match = matches.at(0);
	if (!match) return { code: ADOPTION_CODES.metadataMissing };

	return { id: match.id };
}

async function resolveMedia(resolution: AdoptionResolution, sourceMediaFileId: string): Promise<MediaTarget> {
	const source = resolution.catalog.mediaFiles.get(sourceMediaFileId);
	if (!source) return { code: ADOPTION_CODES.mediaMissing };

	const path = remapSourcePath(source.filePath, resolution.manifest.pathRemap);
	let matches = resolution.mediaByPath.get(path);
	if (!matches) {
		matches = await mediaRepository.findByColumnIn(schema.mediaFiles.filePath, [path]);
		resolution.mediaByPath.set(path, matches);
	}
	const exact = matches.filter((row) => row.size === source.size && row.sourceMtimeMs === source.sourceMtimeMs);
	if (exact.length > 1) return { code: ADOPTION_CODES.mediaConflict };
	const match = exact.at(0);
	if (!match) return { code: ADOPTION_CODES.mediaMissing };

	return { media: { id: match.id, metadataId: match.metadataId } };
}

async function processMediaRow(
	resolution: AdoptionResolution,
	row: Extract<AdoptionSourceRow, { kind: "history" | "progress" }>,
	targetProfileId: string,
): Promise<void> {
	const target = await resolveMedia(resolution, row.mediaFileId);
	if ("code" in target) {
		resolution.items.push(conflictItem(row.kind, row.sourceId, target.code));
		return;
	}

	if (row.kind === "progress") {
		const existing = await playbackRepository.findProgressRows(target.media.metadataId, targetProfileId);
		if (existing.some((progress) => progress.mediaFileId === target.media.id)) {
			resolution.items.push(conflictItem(row.kind, row.sourceId, ADOPTION_CODES.alreadyExists));
			return;
		}
		accept(resolution, row.kind, row.sourceId, targetProfileId, {
			profileId: targetProfileId,
			mediaFileId: target.media.id,
			position: row.position,
			duration: row.duration,
			completed: row.completed,
			audioStreamIndex: row.audioStreamIndex,
			subtitleId: row.subtitleId,
			...(row.dismissedAt === null ? {} : { dismissedAt: new Date(row.dismissedAt * 1000) }),
		});
		return;
	}

	const cacheKey = `${targetProfileId}|${target.media.metadataId}`;
	let viewings = resolution.viewings.get(cacheKey);
	if (!viewings) {
		viewings = await watchedHistoryRepository.findViewingsForTitle(targetProfileId, target.media.metadataId);
		resolution.viewings.set(cacheKey, viewings);
	}
	if (viewings.some((viewing) => viewing.mediaFileId === target.media.id && viewing.watchedAt.getTime() === row.watchedAt * 1000)) {
		resolution.items.push(conflictItem(row.kind, row.sourceId, ADOPTION_CODES.alreadyExists));
		return;
	}
	accept(resolution, row.kind, row.sourceId, targetProfileId, {
		profileId: targetProfileId,
		mediaFileId: target.media.id,
		durationWatched: row.durationWatched ?? 0,
		isFullWatch: row.isFullWatch,
		isManual: row.isManual,
		watchedAt: new Date(row.watchedAt * 1000),
	});
}

async function processPagedRow(resolution: AdoptionResolution, row: AdoptionSourceRow, targetProfileId: string): Promise<void> {
	if (row.kind === "history" || row.kind === "progress") {
		await processMediaRow(resolution, row, targetProfileId);
		return;
	}

	const target = await resolveMetadata(resolution, row.metadataId);
	if ("code" in target) {
		resolution.items.push(conflictItem(row.kind, row.sourceId, target.code));
		return;
	}

	if (row.kind === "rating") {
		const existing = await userRatingsRepository.findByProfileAndMetadata(targetProfileId, target.id);
		if (existing) {
			resolution.items.push(conflictItem(row.kind, row.sourceId, ADOPTION_CODES.alreadyExists));
			return;
		}
		accept(resolution, row.kind, row.sourceId, targetProfileId, {
			profileId: targetProfileId,
			metadataId: target.id,
			rating: row.rating,
		});
		return;
	}

	const existing = (await playlistItemsRepository.findDefaultListIds(targetProfileId, [target.id])).has(target.id);
	if (existing) {
		resolution.items.push(conflictItem(row.kind, row.sourceId, ADOPTION_CODES.alreadyExists));
		return;
	}
	accept(resolution, row.kind, row.sourceId, targetProfileId, { profileId: targetProfileId, metadataId: target.id });
}

async function processStreamPref(
	resolution: AdoptionResolution,
	pref: {
		readonly profileId: string;
		readonly metadataId: string;
		readonly audioLanguage: string | null;
		readonly subtitleLanguage: string | null;
	},
	targetProfileId: string,
): Promise<void> {
	const sourceId = `${pref.profileId}:${pref.metadataId}`;
	const target = await resolveMetadata(resolution, pref.metadataId);
	if ("code" in target) {
		resolution.items.push(conflictItem("stream-prefs", sourceId, target.code));
		return;
	}
	const existing = await profileStreamPrefsRepository.findForTitle(targetProfileId, target.id);
	if (existing) {
		resolution.items.push(conflictItem("stream-prefs", sourceId, ADOPTION_CODES.alreadyExists));
		return;
	}
	accept(resolution, "stream-prefs", sourceId, targetProfileId, {
		profileId: targetProfileId,
		metadataId: target.id,
		audioLanguage: pref.audioLanguage,
		subtitleLanguage: pref.subtitleLanguage,
	});
}

async function processPreferenceOverride(
	resolution: AdoptionResolution,
	override: { readonly profileId: string; readonly key: string; readonly value: string },
	targetProfileId: string,
): Promise<void> {
	const sourceId = `${override.profileId}:${override.key}`;
	if (!isSupportedPreferenceKey(override.key)) {
		resolution.items.push({ kind: "preference-blob", sourceId, status: "unsupported", code: ADOPTION_CODES.unsupported });
		return;
	}

	let overrides = resolution.preferenceOverrides.get(targetProfileId);
	if (!overrides) {
		overrides = await profilePreferencesRepository.listByProfileId({ profileId: targetProfileId });
		resolution.preferenceOverrides.set(targetProfileId, overrides);
	}
	if (Object.hasOwn(overrides, override.key)) {
		resolution.items.push(conflictItem("preference-blob", sourceId, ADOPTION_CODES.alreadyExists));
		return;
	}
	accept(resolution, "preference-blob", sourceId, targetProfileId, {
		profileId: targetProfileId,
		key: override.key,
		value: override.value,
	});
}

type AdoptionOwner = UserDataAdoptionManifest["owners"][number];
type AdoptionOwnerProfile = AdoptionOwner["profiles"][number];

async function prepareResolution(
	manifest: UserDataAdoptionManifest,
): Promise<{ resolution?: AdoptionResolution; failure?: AdoptionPlanResult }> {
	const inspection = await inspectBackupManifest(manifest.sourceBackup);
	if (inspection.status === "invalid") return { failure: sourceFailure(manifest, "manifest_invalid") };

	const catalog = readAdoptionSourceCatalog(
		manifest.sourceBackup,
		manifest.owners.map((owner) => ({
			sourceUserId: owner.sourceUserId,
			sourceProfileIds: owner.profiles.map((profile) => profile.sourceProfileId),
		})),
	);
	if (!catalog) return { failure: sourceFailure(manifest, "unopenable") };

	const { tags } = databaseMaintenanceRepository.getMigrationStatus();
	const knownTags = new Set(tags);
	if (catalog.migrationTags.some((tag) => !knownTags.has(tag))) return { failure: sourceFailure(manifest, "newer_schema") };

	return {
		resolution: {
			manifest,
			catalog,
			legacy: inspection.status === "legacy",
			items: [],
			rows: [],
			metadataByStableKey: new Map(),
			mediaByPath: new Map(),
			viewings: new Map(),
			preferenceOverrides: new Map(),
		},
	};
}

/** `false` means the backup disappeared mid-plan; the caller stops rather than reporting a partial guess. */
async function readPagedKind(
	resolution: AdoptionResolution,
	sourceProfileId: string,
	targetProfileId: string,
	kind: AdoptionSourcePagedKind,
): Promise<boolean> {
	let cursor: string | null = null;
	for (;;) {
		const page = readAdoptionSourcePage(resolution.manifest.sourceBackup, [sourceProfileId], kind, cursor, ADOPTION_SOURCE_PAGE_SIZE);
		if (!page) {
			resolution.items.push({
				kind,
				sourceId: resolution.manifest.sourceBackup,
				status: "failed",
				code: ADOPTION_CODES.sourceInvalid,
				detail: "unopenable",
			});
			return false;
		}
		for (const row of page.rows) await processPagedRow(resolution, row, targetProfileId);
		cursor = page.nextCursor;
		if (cursor === null) return true;
	}
}

async function adoptProfile(
	resolution: AdoptionResolution,
	owner: AdoptionOwner,
	mapping: AdoptionOwnerProfile,
	evidence: AdoptionSourceOwnerEvidence,
): Promise<boolean> {
	const sourceProfile = evidence.profiles.find(
		(profile) => profile.id === mapping.sourceProfileId && profile.userId === owner.sourceUserId,
	);
	if (!sourceProfile) {
		resolution.items.push(conflictItem("rating", mapping.sourceProfileId, ADOPTION_CODES.profileMissing));
		return true;
	}
	const targetProfile = await profilesRepository.findByUserAndId(owner.targetUserId, mapping.targetProfileId);
	if (!targetProfile) {
		resolution.items.push(conflictItem("rating", mapping.targetProfileId, ADOPTION_CODES.profileMissing));
		return true;
	}

	for (const kind of ["rating", "watchlist", "history", "progress"] as const) {
		if (!(await readPagedKind(resolution, mapping.sourceProfileId, targetProfile.id, kind))) return false;
	}
	for (const pref of resolution.catalog.streamPrefs) {
		if (pref.profileId === mapping.sourceProfileId) await processStreamPref(resolution, pref, targetProfile.id);
	}
	for (const override of resolution.catalog.preferenceOverrides) {
		if (override.profileId === mapping.sourceProfileId) await processPreferenceOverride(resolution, override, targetProfile.id);
	}

	return true;
}

async function adoptOwner(resolution: AdoptionResolution, owner: AdoptionOwner): Promise<boolean> {
	const evidence = resolution.catalog.owners.find((entry) => entry.sourceUserId === owner.sourceUserId);
	if (!(evidence?.hasUser && evidence.hasAccount)) {
		resolution.items.push(conflictItem("rating", owner.sourceUserId, ADOPTION_CODES.ownerMissing));
		return true;
	}
	for (const mapping of owner.profiles) {
		if (!(await adoptProfile(resolution, owner, mapping, evidence))) return false;
	}

	return true;
}

/**
 * Builds a dry-run plan for adopting verified user data. Every identity is either explicit in the manifest or
 * matched byte-for-byte; nothing is inferred from email, name, or an id inside a source row. No write is issued.
 */
export async function planUserDataAdoption(manifest: UserDataAdoptionManifest): Promise<AdoptionPlanResult> {
	const { resolution, failure } = await prepareResolution(manifest);
	if (!resolution) return failure ?? sourceFailure(manifest, "unopenable");

	for (const owner of manifest.owners) {
		if (!(await adoptOwner(resolution, owner))) return finish(resolution);
	}

	return finish(resolution);
}
