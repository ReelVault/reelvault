import type { ErrorCode, PluginMediaFile } from "@reelvault/sdk/common";
import type { PluginMediaDeleteOptions, PluginMediaDeleteResult } from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { mediaService } from "@/services/media/media-files/media-files.service";
import { withTimeout } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";

import { pluginMediaService } from "./plugin.media";

function invalid(code: ErrorCode): DomainError {
	return new DomainError("validation", "Plugin media write was rejected", { code });
}

function requireId(value: unknown): string {
	if (typeof value !== "string" || value.trim().length === 0) throw invalid("plugin.media.id_invalid");

	return value;
}

function context(pluginId: string): AdminAuditContext {
	return { sourcePluginId: pluginId };
}

async function timeBoxed<T>(run: () => Promise<T>): Promise<T> {
	return await withTimeout(run(), serverConfig.plugins.runtime.writeTimeoutMs, "Plugin media write");
}

async function readBack(mediaFileId: string): Promise<PluginMediaFile> {
	const mediaFile = await pluginMediaService.get(mediaFileId);
	if (!mediaFile) throw invalid("plugin.media.not_found");

	return mediaFile;
}

/** Moves a library file to a directory confined by the host before touching the row. */
async function move(pluginId: string, mediaFileId: string, targetDirectory: string): Promise<PluginMediaFile> {
	return await timeBoxed(async () => {
		const id = requireId(mediaFileId);
		if (typeof targetDirectory !== "string" || targetDirectory.trim().length === 0) throw invalid("plugin.media.directory_invalid");

		await mediaService.relocate(id, { directory: targetDirectory }, context(pluginId));

		return await readBack(id);
	});
}

/** Renames a library file; only a plain file name is accepted, never a path. */
async function rename(pluginId: string, mediaFileId: string, fileName: string): Promise<PluginMediaFile> {
	return await timeBoxed(async () => {
		const id = requireId(mediaFileId);
		if (
			typeof fileName !== "string" ||
			fileName.length === 0 ||
			fileName === "." ||
			fileName === ".." ||
			fileName.includes("/") ||
			fileName.includes("\\")
		) {
			throw invalid("plugin.media.file_name_invalid");
		}

		await mediaService.relocate(id, { fileName }, context(pluginId));

		return await readBack(id);
	});
}

/** Deletes the row and, only when asked, the confined file. */
async function remove(pluginId: string, mediaFileId: string, options?: PluginMediaDeleteOptions): Promise<PluginMediaDeleteResult> {
	return await timeBoxed(async () => {
		const id = requireId(mediaFileId);
		if (options?.deleteFile !== undefined && typeof options.deleteFile !== "boolean") throw invalid("plugin.media.delete_options_invalid");

		await mediaService.removeForPlugin(id, options?.deleteFile ?? false, context(pluginId));

		return { success: true };
	});
}

export const pluginMediaWriteService = { move, rename, delete: remove };
