import { PLUGIN_HISTORY_DEFAULT_LIMIT, PLUGIN_HISTORY_MAX_LIMIT } from "@reelvault/sdk/common/plugin-runtime-limits";
import type { PluginHistoryEntry, PluginHistoryReadOptions, PluginHistoryStats, PluginHistoryStatsOptions } from "@reelvault/sdk/plugin";
import { currentPluginRequestContext } from "@/plugins/lifecycle/host/plugin-request-context.store";
import { pluginHistoryData } from "@/services/plugins/plugin-data.service";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { clamp } from "@/utils/math/math.utils";

/** Host-side stats bound: how many top titles/genres a stats call ranks. The read page bounds come from the SDK limits. */
export const PLUGIN_HISTORY_TOP_LIMIT = 5;

function pageLimit(limit: number | undefined): number {
	// NaN must not reach clamp: Math.* of NaN is NaN, which would bind as LIMIT NULL — no limit at all.
	const requested = limit ?? PLUGIN_HISTORY_DEFAULT_LIMIT;

	return clamp(Math.trunc(Number.isNaN(requested) ? PLUGIN_HISTORY_DEFAULT_LIMIT : requested), 1, PLUGIN_HISTORY_MAX_LIMIT);
}

function pageOffset(offset: number | undefined): number {
	const requested = offset ?? 0;

	return Number.isFinite(requested) ? Math.max(0, Math.trunc(requested)) : 0;
}

/** An ISO 8601 lower bound; an invalid date is rejected instead of silently dropped. */
function parseSince(since: string | undefined): Date | undefined {
	if (since === undefined) return undefined;

	const date = new Date(since);
	if (Number.isNaN(date.getTime())) {
		throw new DomainError("validation", "Invalid history since timestamp", {
			code: "plugin.history.invalid_since",
			params: { since },
		});
	}

	return date;
}

/**
 * The only profile a plugin may read: the one bound to its own HTTP request.
 * The context must belong to the calling plugin — a context left over from
 * another plugin's route is not this plugin's request. A job, scheduled task
 * or other background call has no request context and cannot read history;
 * such work must accumulate events into plugin storage instead.
 */
function scopedProfileId(pluginId: string, requested: string | undefined): string {
	const context = currentPluginRequestContext();
	if (!context || context.pluginId !== pluginId || context.isPublic || !context.user.id || !context.profileId) {
		throw new DomainError("forbidden", "Plugin history requires a profile-bound request", {
			code: "plugin.history_context_required",
		});
	}

	if (requested !== undefined && requested !== context.profileId) {
		throw new DomainError("forbidden", "Plugin history profile differs from the request profile", {
			code: "plugin.history_profile_forbidden",
		});
	}

	return context.profileId;
}

function toEntry(row: Awaited<ReturnType<typeof pluginHistoryData.findPage>>[number]): PluginHistoryEntry {
	return {
		mediaFileId: row.mediaFileId,
		metadataId: row.metadataId,
		profileId: row.profileId,
		watchedAt: row.watchedAt.toISOString(),
		position: row.position,
		duration: row.duration,
		completed: row.completed,
		...(row.seasonId === null ? {} : { seasonId: row.seasonId }),
		...(row.episodeId === null ? {} : { episodeId: row.episodeId }),
	};
}

export const pluginHistoryService = {
	serviceName: "PluginHistoryService",
	logger: createLogger("PluginHistoryService"),

	async read(pluginId: string, options: PluginHistoryReadOptions = {}): Promise<PluginHistoryEntry[]> {
		const profileId = scopedProfileId(pluginId, options.profileId);

		const rows = await pluginHistoryData.findPage({
			profileId,
			limit: pageLimit(options.limit),
			offset: pageOffset(options.offset),
			since: parseSince(options.since),
		});

		return rows.map((row) => toEntry(row));
	},

	async stats(pluginId: string, options?: PluginHistoryStatsOptions): Promise<PluginHistoryStats> {
		const profileId = scopedProfileId(pluginId, options?.profileId);
		const limit = PLUGIN_HISTORY_TOP_LIMIT;
		const [totals, topMetadataIds, topGenres] = await Promise.all([
			pluginHistoryData.findTotals(profileId),
			pluginHistoryData.findTopMetadataIds(profileId, limit),
			pluginHistoryData.findTopGenres(profileId, limit),
		]);

		return {
			totalWatchTime: totals.totalWatchTime,
			completedCount: totals.completedCount,
			topMetadataIds,
			topGenres,
		};
	},
};
