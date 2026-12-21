import type { ErrorCode, MetadataItem } from "@reelvault/sdk/common";
import type { PluginMetadataPatch, PluginUserRatingUpdate, PluginWatchedUpdate } from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { currentPluginRequestContext } from "@/plugins/lifecycle/host/plugin-request-context.store";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { metadataService } from "@/services/catalog/metadata/metadata.service";
import type { MetadataUpdateBody } from "@/services/catalog/metadata/records/writes.writer";
import { titleHistoryService } from "@/services/users/history/title-history.service";
import { watchedHistoryService } from "@/services/users/history/watched-history.service";
import { userRatingsService } from "@/services/users/ratings/user-ratings.service";
import { deepFreeze } from "@/system/extensions/plugin.object.utils";
import { withTimeout } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { isRecord } from "@/utils/types/type.utils";

import { pluginMetadataService } from "./plugin.metadata";

const MAX_TAGS = 50;
/** A client and the server may disagree by a moment; a later watch date is still refused. */
const FUTURE_SKEW_MS = 60_000;
/** The allow-list is the only contract: a runtime-injected key is never forwarded. */
const PATCH_KEYS = new Set(["title", "originalTitle", "overview", "tagline", "releaseDate", "contentRating"]);

const logger = createLogger("PluginMetadataWrite");

function invalid(code: ErrorCode): DomainError {
	return new DomainError("validation", "Plugin metadata write was rejected", { code });
}

function context(pluginId: string): AdminAuditContext {
	return { sourcePluginId: pluginId };
}

async function timeBoxed<T>(run: () => Promise<T>): Promise<T> {
	return await withTimeout(run(), serverConfig.plugins.runtime.writeTimeoutMs, "Plugin metadata write");
}

function requireId(value: unknown): string {
	if (typeof value !== "string" || value.trim().length === 0) throw invalid("plugin.metadata.id_invalid");

	return value;
}

/**
 * The profile a plugin write may touch. A plugin request is bound to one plugin
 * and one profile, so a write naming another profile — or made through a public
 * or unprofiled route — is refused. A background call without a request context
 * is trusted plugin code acting for the profile it names, like profile policy
 * reads.
 */
function scopedProfileId(pluginId: string, requested: string): string {
	const requestContext = currentPluginRequestContext();
	if (!requestContext) return requested;

	if (requestContext.pluginId !== pluginId || requestContext.isPublic || !requestContext.user.id || !requestContext.profileId) {
		throw new DomainError("forbidden", "Plugin metadata write requires a profile-bound request");
	}

	if (requested !== requestContext.profileId) {
		throw new DomainError("forbidden", "Plugin metadata write profile differs from the request profile", {
			code: "profile.not_owned",
		});
	}

	return requested;
}

/** Freezes a plugin-owned object before validation so it cannot change between checks and the write. */
function frozen(value: unknown): Readonly<Record<string, unknown>> {
	if (!isRecord(value)) throw invalid("plugin.metadata.input_invalid");

	return deepFreeze(structuredClone(value));
}

function requireText(value: unknown): string {
	if (typeof value !== "string" || value.trim().length === 0) throw invalid("plugin.metadata.value_empty");

	return value;
}

function nullableText(value: unknown): string | null {
	if (value === null) return null;

	return requireText(value);
}

/**
 * Validates the six-field patch allow-list and delegates to the same metadata
 * service an admin edit uses, so hooks, cache invalidation and audit are shared.
 * `contentRating` is stored in its own column, independent of the provider's
 * release `status`.
 */
async function updateMetadata(pluginId: string, metadataId: string, patch: PluginMetadataPatch): Promise<MetadataItem> {
	return await timeBoxed(async () => {
		const safe = frozen(patch);
		const keys = Object.keys(safe);
		if (keys.length === 0) throw invalid("plugin.metadata.patch_empty");

		const body: MetadataUpdateBody = {};
		for (const key of keys) {
			if (!PATCH_KEYS.has(key)) throw invalid("plugin.metadata.patch_field_invalid");
			const value = (safe as Record<string, unknown>)[key];
			if (value === undefined) throw invalid("plugin.metadata.value_empty");

			switch (key) {
				case "title":
					body.title = requireText(value);
					break;
				case "releaseDate":
					body.releaseDate = requireText(value);
					break;
				case "originalTitle":
					body.originalTitle = nullableText(value);
					break;
				case "overview":
					body.overview = nullableText(value);
					break;
				case "tagline":
					body.tagline = nullableText(value);
					break;
				case "contentRating":
					body.contentRating = nullableText(value);
					break;
				default:
					throw invalid("plugin.metadata.patch_field_invalid");
			}
		}

		await metadataService.update(
			requireId(metadataId),
			body,
			{ fields: "id,title,originalTitle,overview,tagline,releaseDate,contentRating" },
			context(pluginId),
		);

		return (await pluginMetadataService.get(metadataId)) ?? null;
	}).then((result) => {
		if (!result) throw invalid("plugin.metadata.not_found");

		return result;
	});
}

async function setUserRating(pluginId: string, input: PluginUserRatingUpdate): Promise<void> {
	await timeBoxed(async () => {
		const safe = frozen(input);
		const metadataId = requireId(safe.metadataId);
		const profileId = scopedProfileId(pluginId, requireId(safe.profileId));
		const { rating } = safe;
		if (rating !== null && (typeof rating !== "number" || !Number.isInteger(rating) || rating < 0 || rating > 2)) {
			throw invalid("plugin.metadata.rating_invalid");
		}

		if (rating === null) await userRatingsService.delete(metadataId, profileId);
		else await userRatingsService.rate({ metadataId, rating }, profileId);

		recordAuditSafe(
			{
				action: "update",
				resourceType: "user_rating",
				resourceId: metadataId,
				after: { metadataId, profileId, rating },
				context: context(pluginId),
			},
			logger,
		);
	});
}

/** Replaces the complete tag set with trimmed, case-insensitively deduplicated names. */
async function setTags(pluginId: string, metadataId: string, tags: string[]): Promise<void> {
	await timeBoxed(async () => {
		const id = requireId(metadataId);
		if (!Array.isArray(tags) || tags.length > MAX_TAGS) throw invalid("plugin.metadata.tags_invalid");

		const seen = new Set<string>();
		const normalized: string[] = [];
		for (const tag of tags) {
			if (typeof tag !== "string" || tag.trim().length === 0) throw invalid("plugin.metadata.tags_invalid");
			const name = tag.trim();
			const key = name.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			normalized.push(name);
		}

		await metadataService.setTags(id, normalized, context(pluginId));
	});
}

function watchedDate(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw invalid("plugin.metadata.watched_at_invalid");
	const date = new Date(value);
	if (Number.isNaN(date.getTime()) || date.getTime() > Date.now() + FUTURE_SKEW_MS) throw invalid("plugin.metadata.watched_at_invalid");

	return date.toISOString();
}

async function setWatched(pluginId: string, input: PluginWatchedUpdate): Promise<void> {
	await timeBoxed(async () => {
		const safe = frozen(input);
		const metadataId = requireId(safe.metadataId);
		const profileId = scopedProfileId(pluginId, requireId(safe.profileId));
		if (typeof safe.watched !== "boolean") throw invalid("plugin.metadata.watched_invalid");
		const watchedAt = watchedDate(safe.watchedAt);
		const before = (await watchedHistoryService.isWatched(metadataId, profileId)).watched;

		if (safe.watched) await titleHistoryService.addViewing(metadataId, { watchedAt }, profileId, context(pluginId));
		else await titleHistoryService.clearViewings(metadataId, profileId, context(pluginId));

		recordAuditSafe(
			{
				action: "update",
				resourceType: "metadata_watched",
				resourceId: metadataId,
				before: { metadataId, profileId, watched: before },
				after: { metadataId, profileId, watched: safe.watched, watchedAt },
				context: context(pluginId),
			},
			logger,
		);
	});
}

export const pluginMetadataWriteService = {
	update: updateMetadata,
	setUserRating,
	setTags,
	setWatched,
};
