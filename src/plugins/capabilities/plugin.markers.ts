import { type CreateMediaMarker, type MediaMarker, validatePluginMarkers } from "@reelvault/sdk/common";

import { toPublicMarker } from "@/integrations/drizzle-orm/utils/media-marker.mapper";
import { pluginMarkerData, pluginMediaData } from "@/services/plugins/plugin-data.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { assertExists, DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

/**
 * A JS plugin can hand markers outside the TS types — the database enum is
 * TS-only, so an unknown type or a non-finite/negative/inverted range would be
 * stored and handed back to clients verbatim. The SDK validator (shared with
 * the test host) refuses it here and stamps the host-owned source/pluginId, so
 * a plugin cannot spoof another plugin's or a manual marker's ownership.
 */
function assertValidMarkers(pluginId: string, markers: readonly CreateMediaMarker[]): readonly CreateMediaMarker[] {
	const validation = validatePluginMarkers(pluginId, markers);
	if (validation.ok) return validation.markers;

	if (validation.reason === "not-array") {
		throw new DomainError("validation", `Plugin '${pluginId}' markers must be an array`, {
			code: "plugin.marker_invalid",
			params: { plugin: pluginId },
		});
	}

	const { type } = validation;
	const paramType = typeof type === "string" || typeof type === "number" || typeof type === "boolean" || type === null ? type : undefined;
	throw new DomainError("validation", `Plugin '${pluginId}' marker is invalid`, {
		code: "plugin.marker_invalid",
		params: { plugin: pluginId, type: paramType },
	});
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
		const validatedMarkers = assertValidMarkers(pluginId, markers);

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
				validatedMarkers,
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
