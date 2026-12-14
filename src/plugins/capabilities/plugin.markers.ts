import { type CreateMediaMarker, type MediaMarker, mediaMarkerTypes } from "@reelvault/sdk/common";
import { toPublicMarker } from "@/integrations/drizzle-orm/utils/media-marker.mapper";
import { pluginMarkerData, pluginMediaData } from "@/services/plugins/plugin-data.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { assertExists, DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { isRecord } from "@/utils/types/type.utils";

/**
 * A JS plugin can hand markers outside the TS types — the database enum is
 * TS-only, so an unknown type or a non-finite/inverted range would be stored
 * and handed back to clients verbatim. Refuse it here instead.
 */
function assertValidMarkers(pluginId: string, markers: readonly CreateMediaMarker[]): void {
	const candidate: unknown = markers;
	if (!Array.isArray(candidate)) {
		throw new DomainError("validation", `Plugin '${pluginId}' markers must be an array`, {
			code: "plugin.marker_invalid",
			params: { plugin: pluginId },
		});
	}

	for (const marker of markers) {
		if (!isRecord(marker)) {
			throw new DomainError("validation", `Plugin '${pluginId}' marker is invalid`, {
				code: "plugin.marker_invalid",
				params: { plugin: pluginId },
			});
		}

		if (
			!(mediaMarkerTypes.includes(marker.type) && Number.isFinite(marker.startSeconds) && Number.isFinite(marker.endSeconds)) ||
			marker.endSeconds < marker.startSeconds
		) {
			throw new DomainError("validation", `Plugin '${pluginId}' marker is invalid`, {
				code: "plugin.marker_invalid",
				params: { plugin: pluginId, type: marker.type },
			});
		}
	}
}

export const pluginMarkersService = {
	serviceName: "PluginMarkersService",
	logger: createLogger("PluginMarkersService"),

	async list(pluginId: string, mediaFileId: string): Promise<MediaMarker[]> {
		// Scoped to the calling plugin: a plugin must not observe other plugins'
		// or manually created markers (set/clear are scoped the same way).
		const markers = await pluginMarkerData.findByMediaFileIdAndPlugin(mediaFileId, pluginId);

		return markers.map((item) => toPublicMarker(item));
	},

	async setMarkers(pluginId: string, mediaFileId: string, markers: readonly CreateMediaMarker[]): Promise<MediaMarker[]> {
		assertValidMarkers(pluginId, markers);

		const saved = await pluginMarkerData.transaction(async (tx) => {
			const mediaFileExists = await pluginMediaData.isExists({ primaryId: mediaFileId, tx });
			assertExists(
				mediaFileExists,
				"Media file",
				mediaFileId,
				new DomainError("not_found", `Media file ${mediaFileId} was not found`, { code: "media_file.not_found" }),
			);

			return await pluginMarkerData.replaceMarkersForMediaFile(
				mediaFileId,
				markers,
				{
					pluginId,
					source: "plugin",
				},
				tx,
			);
		});

		const publicMarkers = saved.map((item) => toPublicMarker(item));

		pluginEventBus.publish("media.markers.updated", {
			mediaFileId,
			markerCount: publicMarkers.length,
		});

		return publicMarkers;
	},

	async clearMarkers(pluginId: string, mediaFileId: string): Promise<void> {
		// Clear only the calling plugin's markers — other plugins' and manually
		// created markers must survive (scoped replace, same as setMarkers).
		await pluginMarkerData.replaceMarkersForMediaFile(mediaFileId, [], { pluginId, source: "plugin" });
		pluginEventBus.publish("media.markers.updated", {
			mediaFileId,
			markerCount: 0,
		});
	},
};
