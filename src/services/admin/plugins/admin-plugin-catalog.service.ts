import { join } from "node:path";

import type {
	InstallCatalogPluginResponse,
	PluginCatalogResult,
	PluginRepository,
	PluginValidationResult,
	UpdatePluginRepositoryBody,
} from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import { pluginStorageService } from "@/plugins/capabilities/plugin.storage";
import { pluginCatalogService } from "@/plugins/catalog/plugin-catalog.service";
import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { pluginBlobData } from "@/services/plugins/plugin-data.service";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

/** Bound the blob-key enumeration in the preview; the storage service applies its own cap. */
const UNINSTALL_PREVIEW_BLOB_LIMIT = 1000;

export const adminPluginCatalogService = {
	logger: createLogger("AdminPluginCatalog"),

	async listRepositories(): Promise<PluginRepository[]> {
		return await pluginCatalogService.listRepositories();
	},

	async createRepository(body: { name: string; url: string; token?: string }, context: AdminAuditContext): Promise<PluginRepository> {
		const repository = await pluginCatalogService.createRepository(body);
		recordAuditSafe(
			{
				action: "create",
				resourceType: "plugin_repository",
				resourceId: repository.id,
				resourceName: repository.name,
				after: { name: repository.name, url: repository.url, hasToken: repository.hasToken },
				context,
			},
			adminPluginCatalogService.logger,
		);

		return repository;
	},

	async updateRepository(id: string, body: UpdatePluginRepositoryBody, context: AdminAuditContext): Promise<PluginRepository> {
		// awaits: sequential — the before snapshot is read before the repository is updated
		const before = await pluginCatalogService.listRepositories().then((rows) => rows.find((row) => row.id === id));
		const repository = await pluginCatalogService.updateRepository(id, body);
		recordAuditSafe(
			{
				action: "update",
				resourceType: "plugin_repository",
				resourceId: id,
				resourceName: repository.name,
				before: before ? { name: before.name, url: before.url, enabled: before.enabled, hasToken: before.hasToken } : null,
				after: { name: repository.name, url: repository.url, enabled: repository.enabled, hasToken: repository.hasToken },
				context,
			},
			adminPluginCatalogService.logger,
		);

		return repository;
	},

	async deleteRepository(id: string, context: AdminAuditContext): Promise<{ success: boolean }> {
		const before = await pluginCatalogService.listRepositories().then((rows) => rows.find((row) => row.id === id));
		if (!before) throw new DomainError("not_found", `Plugin repository not found: ${id}`, { code: "plugin.repository_not_found" });

		await pluginCatalogService.deleteRepository(id);
		recordAuditSafe(
			{
				action: "delete",
				resourceType: "plugin_repository",
				resourceId: id,
				resourceName: before.name,
				before: { name: before.name, url: before.url },
				context,
			},
			adminPluginCatalogService.logger,
		);

		return { success: true };
	},

	async refreshRepository(id: string, context: AdminAuditContext): Promise<PluginRepository> {
		const repository = await pluginCatalogService.refreshRepository(id);
		recordAuditSafe(
			{
				action: "update",
				resourceType: "plugin_repository",
				resourceId: id,
				resourceName: repository.name,
				after: { action: "refresh", lastRefreshedAt: repository.lastRefreshedAt, lastErrorCode: repository.lastErrorCode },
				context,
			},
			adminPluginCatalogService.logger,
		);

		return repository;
	},

	async getCatalog(): Promise<PluginCatalogResult> {
		return await pluginCatalogService.getCatalog();
	},

	async install(
		body: { repositoryId: string; pluginId: string; version?: string },
		context: AdminAuditContext,
	): Promise<InstallCatalogPluginResponse> {
		const result = await pluginCatalogService.installFromCatalog(body);
		recordAuditSafe(
			{
				action: "update",
				resourceType: "plugin_catalog_install",
				resourceId: result.pluginId,
				resourceName: result.pluginId,
				after: {
					version: result.version,
					upgraded: result.upgraded,
					repositoryId: body.repositoryId,
					requestedVersion: body.version ?? null,
				},
				context,
			},
			adminPluginCatalogService.logger,
		);

		return result;
	},

	async installUploadedArchive(file: File, context: AdminAuditContext): Promise<InstallCatalogPluginResponse> {
		const result = await pluginCatalogService.installFromArchive(file, { source: `upload:${file.name}` });
		recordAuditSafe(
			{
				action: "update",
				resourceType: "plugin_upload_install",
				resourceId: result.pluginId,
				resourceName: result.pluginId,
				after: { version: result.version, upgraded: result.upgraded, fileName: file.name, size: file.size },
				context,
			},
			adminPluginCatalogService.logger,
		);

		return result;
	},

	/** Dry run of an uploaded archive. Read-only, so nothing is audited. */
	async validateUploadedArchive(file: File): Promise<PluginValidationResult> {
		return await pluginCatalogService.validateArchive(file);
	},

	/** Read-only preview of the package directory and stored keys an uninstall would remove. */
	async previewUninstall(pluginId: string): Promise<{ pluginId: string; dryRun: true; directories: string[]; dataKeys: string[] }> {
		const records = await pluginManager.getInstalledRecords();
		const installed =
			records.some((record) => record.id === pluginId) || (await pluginManager.getStatus()).some((status) => status.id === pluginId);
		if (!installed)
			throw new DomainError("not_found", `Plugin is not installed: ${pluginId}`, {
				code: "plugin.not_installed",
				params: { plugin: pluginId },
			});

		const record = records.find((item) => item.id === pluginId);
		const [storageKeys, blobs] = await Promise.all([
			pluginStorageService.list(pluginId),
			pluginBlobData.findByPlugin(pluginId, { limit: UNINSTALL_PREVIEW_BLOB_LIMIT }),
		]);

		return {
			pluginId,
			dryRun: true,
			directories: [join(serverConfig.paths.plugins, record?.record.directory ?? pluginId)],
			dataKeys: [...storageKeys.map((key) => `storage:${key}`), ...blobs.map((blob) => `blob:${blob.key}`)],
		};
	},

	async uninstall(pluginId: string, context: AdminAuditContext): Promise<{ success: true }> {
		await pluginCatalogService.uninstallPlugin(pluginId);
		recordAuditSafe(
			{
				action: "delete",
				resourceType: "plugin",
				resourceId: pluginId,
				resourceName: pluginId,
				after: { action: "uninstall" },
				context,
			},
			adminPluginCatalogService.logger,
		);

		return { success: true };
	},
};
