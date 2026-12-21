import type { PlaybackArtifact, PlaybackArtifactWrite } from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import { mediaArtifactsService } from "@/services/artifacts/media-artifacts.service";
import { MIB } from "@/utils/bytes/bytes.utils";
import { DomainError } from "@/utils/errors/domain.errors";

function assertWithinPluginQuota(pluginId: string, totalBytes: number): void {
	const maxTotalBytes = serverConfig.plugins.artifacts.maxTotalBytesPerPlugin;
	if (totalBytes > maxTotalBytes) {
		throw new DomainError(
			"validation",
			`Plugin '${pluginId}' artifact storage must not exceed ${(maxTotalBytes / MIB).toFixed(0)} MB (${maxTotalBytes} bytes).`,
			{ code: "plugin.artifact.quota_exceeded" },
		);
	}
}

/**
 * Plugin-facing facade over the shared media-artifacts store. Core generators
 * (trickplay) write to the same store with their own budget; only this boundary
 * applies the per-plugin quota (`plugins.artifacts.maxTotalBytesPerPlugin`).
 */
export const pluginArtifactsService = {
	list(mediaFileId: string): Promise<PlaybackArtifact[]> {
		return mediaArtifactsService.list(mediaFileId);
	},

	write(pluginId: string, artifact: PlaybackArtifactWrite): Promise<PlaybackArtifact> {
		return mediaArtifactsService.write(pluginId, artifact, {
			assertWithinQuota: (_ownerId, bytesAfterWrite) => assertWithinPluginQuota(pluginId, bytesAfterWrite),
		});
	},

	deleteByMediaFileIdAndKind(mediaFileId: string, kind: string, pluginId?: string): Promise<number> {
		return mediaArtifactsService.deleteByMediaFileIdAndKind(mediaFileId, kind, pluginId);
	},

	/** Used on uninstall: drops every artifact row and file the plugin produced. */
	removeForPlugin(pluginId: string): Promise<number> {
		return mediaArtifactsService.removeForOwner(pluginId);
	},
};
