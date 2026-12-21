import {
	ApprovePluginGrantBodySchema,
	CreatePluginRepositoryBodySchema,
	InstallCatalogPluginBodySchema,
	InstallCatalogPluginResponseSchema,
	MetadataProviderConfigurationSchema,
	PLUGIN_INCLUDES,
	type PluginAdminStatus,
	PluginAdminStatusSchema,
	PluginBulkStateBodySchema,
	PluginBulkStateResultSchema,
	PluginByIdResponseSchema,
	PluginCatalogResultSchema,
	PluginConfigDetailsSchema,
	PluginConfigExportSchema,
	PluginContributionsViewSchema,
	type PluginGrantView,
	PluginGrantViewSchema,
	PluginOperationStatsQuerySchema,
	PluginOperationStatsViewSchema,
	PluginRepositorySchema,
	PluginUiSettingsSchema,
	PluginValidationResultSchema,
	ResetPluginConfigBodySchema,
	ResetPluginOperationBodySchema,
	UpdatePluginBodySchema,
	UpdatePluginConfigBodySchema,
	UpdatePluginRepositoryBodySchema,
	UpdatePluginUiSettingsBodySchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";

import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { includeFieldSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { PluginArchiveUpload, PluginIdParams, RepositoryIdParams } from "@/api/schemas/common/route-params.schema";
import { adminPluginCatalogService } from "@/services/admin/plugins/admin-plugin-catalog.service";
import {
	exportPluginConfig,
	getPluginConfig,
	importPluginConfig,
	resetPluginConfig,
	updatePluginConfig,
} from "@/services/admin/plugins/plugin-config.service";
import { getPluginContributions } from "@/services/admin/plugins/plugin-contributions.service";
import { approvePluginGrant, getPluginGrant, revokePluginGrant } from "@/services/admin/plugins/plugin-grants.service";
import { getPluginOperationStats, resetPluginOperationCircuits } from "@/services/admin/plugins/plugin-operations.service";
import {
	changePluginStatus,
	getPluginStatus,
	reloadAllPlugins,
	setPluginCspEnabled,
	setPluginPinned,
	setPluginsEnabled,
} from "@/services/admin/plugins/plugin-state.service";
import { getPluginUiSettings, resetPluginUiSettings, updatePluginUiSettings } from "@/services/admin/plugins/plugin-ui.service";
import { getPermissions } from "@/services/auth/permissions/permission.service";
import { parseMetadataIncludes } from "@/services/catalog/metadata/records/metadata-state.reader";
import { pluginAdminService } from "@/services/plugins/plugin-admin.service";
import { DomainError } from "@/utils/errors/domain.errors";

/** A preview needs no options; a real uninstall must echo the plugin id back. */
const UninstallPluginBodySchema = t.Optional(t.Object({ dryRun: t.Optional(t.Boolean()), confirm: t.Optional(t.String()) }));
const UninstallPluginPreviewSchema = t.Object({
	pluginId: t.String(),
	dryRun: t.Literal(true),
	directories: t.Array(t.String()),
	dataKeys: t.Array(t.String()),
});

const PLUGIN_INCLUDE_NAMES: ReadonlySet<string> = new Set(PLUGIN_INCLUDES);

/**
 * `GET /:pluginId` query: `include` with at most three names. The names
 * themselves are checked by the handler against `PLUGIN_INCLUDES`, so an
 * unknown one answers `validation.invalid_include` instead of a schema error.
 */
const PluginByIdQuerySchema = t.Object({
	include: includeFieldSchema(PLUGIN_INCLUDES.length),
});

/** The fragments the by-id read does not already carry: contributions, config and grant, each only when asked for. */
async function pluginFragments(
	pluginId: string,
	permissions: ReturnType<typeof getPermissions>,
	included: ReadonlySet<string>,
): Promise<Record<string, unknown>> {
	const fragment: Record<string, unknown> = {};
	const [contributions, config, grant] = await Promise.all([
		included.has("contributions") ? getPluginContributions(pluginId) : undefined,
		included.has("config") ? getPluginConfig(pluginId) : undefined,
		included.has("grant") ? getPluginGrant(pluginId, permissions) : undefined,
	]);

	if (contributions) fragment.contributions = contributions;
	if (config) fragment.config = config;
	if (grant) fragment.grant = grant;

	return fragment;
}

export const adminPluginRoutes = adminShell()
	.model({
		"admin.plugins": t.Array(PluginAdminStatusSchema),
		"admin.plugin": PluginAdminStatusSchema,
		"admin.pluginById": PluginByIdResponseSchema,
		"admin.pluginConfig": PluginConfigDetailsSchema,
		"admin.pluginContributions": PluginContributionsViewSchema,
		"admin.pluginRepositories": t.Array(PluginRepositorySchema),
		"admin.pluginRepository": PluginRepositorySchema,
		"admin.pluginCatalog": PluginCatalogResultSchema,
		"admin.updatePluginConfig": UpdatePluginConfigBodySchema,
		"admin.pluginConfigExport": PluginConfigExportSchema,
		"admin.resetPluginConfig": ResetPluginConfigBodySchema,
		// Elysia derives the map-built `apiVersion` union as never; the SDK static type is the schema's own.
		"admin.pluginGrant": t.Unsafe<PluginGrantView>(PluginGrantViewSchema),
		"admin.pluginOperationStats": PluginOperationStatsViewSchema,
		"admin.approvePluginGrant": ApprovePluginGrantBodySchema,
		"admin.pluginBulkState": PluginBulkStateBodySchema,
		"admin.pluginBulkStateResult": PluginBulkStateResultSchema,
		"admin.pluginUiSettings": PluginUiSettingsSchema,
		"admin.updatePluginUiSettings": UpdatePluginUiSettingsBodySchema,
		"admin.metadataProviderConfigurations": t.Array(MetadataProviderConfigurationSchema),
	})
	.get("/plugins", async ({ user }) => await pluginAdminService.list(getPermissions(user)), {
		response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.plugins" },
		detail: {
			operationId: "listAdminPlugins",
			summary: "List plugin runtime status and the phase of any failed load without exposing configuration values",
			description: "List plugin runtime status and the phase of any failed load without exposing configuration values.",
		},
	})
	.post("/plugins/bulk-reload", async ({ actor }) => await reloadAllPlugins(actor), {
		rateLimit: routeLimit("admin-plugins-reload", 10),
		response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.plugins" },
		detail: {
			operationId: "bulkReloadAdminPlugins",
			summary: "Reloads all discovered plugins from the plugins directory",
			description: "Reloads all discovered plugins from the plugins directory.",
		},
	})
	.get("/plugins/call-stats", ({ query, user }) => getPluginOperationStats(query.pluginId, getPermissions(user)), {
		query: PluginOperationStatsQuerySchema,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: "admin.pluginOperationStats" },
		detail: {
			operationId: "listAdminPluginsCallStats",
			summary: "Read plugin call statistics",
			description:
				"Bounded, sorted snapshot of in-memory operation circuit counters since boot, with the server's reset decision. No secrets or persistence.",
		},
	})
	.delete("/plugins/:pluginId/call-stats", ({ params, body, actor }) => resetPluginOperationCircuits(params.pluginId, body, actor), {
		rateLimit: routeLimit("admin-plugin-operation-reset", 10),
		params: PluginIdParams,
		body: ResetPluginOperationBodySchema,
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: "admin.pluginOperationStats" },
		detail: {
			operationId: "deleteAdminPluginCallStats",
			summary: "Clear one operation's circuit for a plugin, or every circuit when no operation is given",
			description:
				"Clear one operation's circuit for a plugin, or every circuit when no operation is given. Requires plugin.manage; audited.",
		},
	})
	.get(
		"/plugins/:pluginId",
		async ({ params, query, user }) => {
			const permissions = getPermissions(user);
			const included = parseMetadataIncludes(query.include, PLUGIN_INCLUDE_NAMES);
			const [core, fragments] = await Promise.all([
				getPluginStatus(params.pluginId, permissions),
				pluginFragments(params.pluginId, permissions, included),
			]);

			// This route alone answers the core row by default, restoring each
			// fragment only on request (the service keeps its shape for other callers).
			return { ...core, ...fragments };
		},
		{
			params: PluginIdParams,
			query: PluginByIdQuerySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "admin.pluginById" },
			detail: {
				operationId: "getAdminPlugin",
				summary: "Get the runtime status of a specific plugin",
				description:
					"Get the runtime status of a specific plugin. The response is the plugin row by default; `include` adds what the plugin contributes (`contributions`, exactly as the contributions route returns it), its redacted configuration (`config`) or its consent view (`grant`). An unknown include value answers 400 `validation.invalid_include`.",
			},
		},
	)
	.get("/plugins/:pluginId/contributions", async ({ params }) => await getPluginContributions(params.pluginId), {
		params: PluginIdParams,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "admin.pluginContributions" },
		detail: {
			operationId: "listAdminPluginContributions",
			summary: "Compare a plugin's declared and registered contributions",
			description:
				"Compare what the plugin's manifest declares with what it registered at runtime, plus its live storage and HTTP quota use. Read-only; no handler, configuration value or secret is returned.",
		},
	})
	.post("/plugins/:pluginId/reload", async ({ params, actor }) => await changePluginStatus("reload", params.pluginId, actor), {
		rateLimit: routeLimit("admin-plugin-reload", 10),
		params: PluginIdParams,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "admin.plugin" },
		detail: {
			operationId: "reloadAdminPlugin",
			summary: "Reloads a specific plugin by unregistering and re-executing its lifecycle",
			description: "Reloads a specific plugin by unregistering and re-executing its lifecycle.",
		},
	})
	.get("/plugins/:pluginId/ui", async ({ params }) => await getPluginUiSettings(params.pluginId), {
		params: PluginIdParams,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "admin.pluginUiSettings" },
		detail: {
			operationId: "getAdminPluginUi",
			summary: "List the UI contributions of a plugin with their on/off state, plus the plugin-wide master switch",
			description: "List the UI contributions of a plugin with their on/off state, plus the plugin-wide master switch.",
		},
	})
	.put("/plugins/:pluginId/ui", async ({ params, body, actor }) => await updatePluginUiSettings(params.pluginId, body, actor), {
		rateLimit: routeLimit("admin-plugin-ui-update", 30),
		params: PluginIdParams,
		body: "admin.updatePluginUiSettings",
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "admin.pluginUiSettings" },
		detail: {
			operationId: "putAdminPluginUi",
			summary: "Hide parts of a plugin's UI (or all of it)",
			description:
				"Hide parts of a plugin's UI (or all of it). Contributions not listed stay visible; an unknown key is rejected with plugin_ui.unknown_contribution.",
		},
	})
	.delete("/plugins/:pluginId/ui", async ({ params, actor }) => await resetPluginUiSettings(params.pluginId, actor), {
		rateLimit: routeLimit("admin-plugin-ui-reset", 30),
		params: PluginIdParams,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "admin.pluginUiSettings" },
		detail: {
			operationId: "deleteAdminPluginUi",
			summary: "Show every part of a plugin's UI again",
			description: "Show every part of a plugin's UI again.",
		},
	})
	.patch(
		"/plugins/:pluginId",
		async ({ params, body, actor }) => {
			let status: PluginAdminStatus | undefined;
			if (body.enabled !== undefined) status = await changePluginStatus(body.enabled ? "enable" : "disable", params.pluginId, actor);
			if (body.pinned !== undefined) status = await setPluginPinned(params.pluginId, body.pinned, actor);
			if (body.cspEnabled !== undefined) status = await setPluginCspEnabled(params.pluginId, body.cspEnabled, actor);
			if (status === undefined) throw new DomainError("validation", "Nothing to update", { code: "admin.plugin.update_empty" });

			return status;
		},
		{
			rateLimit: routeLimit("admin-plugin-update", 30),
			params: PluginIdParams,
			body: UpdatePluginBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "admin.plugin" },
			detail: {
				operationId: "updatePlugin",
				summary: "Update a plugin",
				description:
					"Change one or more plugin settings: `enabled` loads or unloads the plugin, `pinned` keeps the installed version so the catalog offers no update, and `cspEnabled` allows or refuses the content-security-policy sources its manifest declares. Installed plugins only for `pinned` and `cspEnabled`.",
			},
		},
	)
	.get("/plugins/:pluginId/grant", async ({ params, user }) => await getPluginGrant(params.pluginId, getPermissions(user)), {
		params: PluginIdParams,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "admin.pluginGrant" },
		detail: {
			operationId: "getAdminPluginGrant",
			summary: "Read a plugin's consent grant",
			description: "Read a plugin's consent: the permissions and reasons it declares, the hash of those declarations and the stored grant.",
		},
	})
	.put(
		"/plugins/:pluginId/grant",
		async ({ params, body, user, actor }) => await approvePluginGrant(params.pluginId, user?.id ?? "admin", body.capabilities, actor),
		{
			rateLimit: routeLimit("admin-plugin-grant-approve", 5),
			params: PluginIdParams,
			body: "admin.approvePluginGrant",
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "admin.pluginGrant" },
			detail: {
				operationId: "putAdminPluginGrant",
				summary: "Grant the declared permissions (or a subset of their capabilities) and reload the plugin",
				description: "Grant the declared permissions (or a subset of their capabilities) and reload the plugin.",
			},
		},
	)
	.delete("/plugins/:pluginId/grant", async ({ params, actor }) => await revokePluginGrant(params.pluginId, actor), {
		rateLimit: routeLimit("admin-plugin-grant-revoke", 10),
		params: PluginIdParams,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "admin.pluginGrant" },
		detail: {
			operationId: "deleteAdminPluginGrant",
			summary: "Withdraw consent and unload the plugin until it is approved again",
			description: "Withdraw consent and unload the plugin until it is approved again.",
		},
	})
	.get("/plugins/:pluginId/config", async ({ params }) => await getPluginConfig(params.pluginId), {
		params: PluginIdParams,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "admin.pluginConfig" },
		detail: {
			operationId: "getAdminPluginConfig",
			summary: "Retrieve a plugin configuration with schema fields descriptor and sanitized values",
			description: "Retrieve a plugin configuration with schema fields descriptor and sanitized values.",
		},
	})
	.put("/plugins/:pluginId/config", async ({ params, body, actor }) => await updatePluginConfig(params.pluginId, body, actor), {
		rateLimit: routeLimit("admin-plugin-config-update", 30),
		params: PluginIdParams,
		body: "admin.updatePluginConfig",
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "admin.pluginConfig" },
		detail: {
			operationId: "putAdminPluginConfig",
			summary: "Update plugin configuration, store values, and hot reload the plugin",
			description: "Update plugin configuration, store values, and hot reload the plugin.",
		},
	})
	.delete("/plugins/:pluginId/config", async ({ params, body, actor }) => await resetPluginConfig(params.pluginId, body.keys, actor), {
		rateLimit: routeLimit("admin-plugin-config-reset", 10),
		params: PluginIdParams,
		body: "admin.resetPluginConfig",
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "admin.pluginConfig" },
		detail: {
			operationId: "deleteAdminPluginConfig",
			summary: "Restore the defaults for the listed configuration fields, or for every stored value when no keys are given",
			description:
				"Restore the defaults for the listed configuration fields, or for every stored value when no keys are given. Reloads the plugin.",
		},
	})
	.post("/plugins/bulk-update", async ({ body, actor }) => await setPluginsEnabled(body, actor), {
		rateLimit: routeLimit("admin-plugins-bulk-state", 10),
		body: "admin.pluginBulkState",
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: "admin.pluginBulkStateResult" },
		detail: {
			operationId: "bulkUpdateAdminPlugins",
			summary: "Enable or disable several plugins at once",
			description: "Enable or disable several plugins at once. Each plugin is attempted on its own and reported in the result.",
		},
	})
	.get("/plugins/:pluginId/config/export", async ({ params }) => await exportPluginConfig(params.pluginId), {
		params: PluginIdParams,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "admin.pluginConfigExport" },
		detail: {
			operationId: "getAdminPluginConfigExport",
			summary: "Export the plugin configuration without its secret fields",
			description: "Export the plugin configuration without its secret fields.",
		},
	})
	.post("/plugins/:pluginId/config/import", async ({ params, body, actor }) => await importPluginConfig(params.pluginId, body, actor), {
		rateLimit: routeLimit("admin-plugin-config-import", 10),
		params: PluginIdParams,
		body: "admin.pluginConfigExport",
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "admin.pluginConfig" },
		detail: {
			operationId: "importAdminPluginConfig",
			summary: "Apply an exported plugin configuration",
			description:
				"Apply an exported plugin configuration. Secret fields in the file are ignored; everything else is validated and the plugin reloads.",
		},
	})
	.get("/plugin-repositories", async () => await adminPluginCatalogService.listRepositories(), {
		response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.pluginRepositories" },
		detail: {
			operationId: "listAdminPluginRepositories",
			summary: "List catalog repositories (manifest sources)",
			description: "List catalog repositories (manifest sources). Access tokens are never returned.",
		},
	})
	.post("/plugin-repositories", async ({ body, actor }) => await adminPluginCatalogService.createRepository(body, actor), {
		body: CreatePluginRepositoryBodySchema,
		rateLimit: routeLimit("admin-plugin-repository-create", 10),
		response: {
			...ROUTE_ERRORS.VALIDATED_ADMIN,
			200: "admin.pluginRepository",
		},
		detail: {
			operationId: "createAdminPluginRepository",
			summary: "Add a plugin catalog repository",
			description: "Add a plugin catalog repository. An optional access token enables private repositories (stored encrypted).",
		},
	})
	.patch(
		"/plugin-repositories/:repositoryId",
		async ({ params, body, actor }) => await adminPluginCatalogService.updateRepository(params.repositoryId, body, actor),
		{
			rateLimit: routeLimit("admin-plugin-repository-update", 10),
			params: RepositoryIdParams,
			body: UpdatePluginRepositoryBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "admin.pluginRepository" },
			detail: {
				operationId: "updateAdminPluginRepository",
				summary: "Rename a repository, change its URL/token, or toggle it",
				description: "Rename a repository, change its URL/token, or toggle it.",
			},
		},
	)
	.delete(
		"/plugin-repositories/:repositoryId",
		async ({ params, actor, set }) => {
			await adminPluginCatalogService.deleteRepository(params.repositoryId, actor);
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("admin-plugin-repository-delete", 10),
			params: RepositoryIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "deleteAdminPluginRepository",
				summary: "Remove a catalog repository",
				description: "Remove a catalog repository. Installed plugins are not uninstalled.",
			},
		},
	)
	.post(
		"/plugin-repositories/:repositoryId/refresh",
		async ({ params, actor }) => await adminPluginCatalogService.refreshRepository(params.repositoryId, actor),
		{
			params: RepositoryIdParams,
			rateLimit: routeLimit("admin-plugin-repository-refresh", 10),
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "admin.pluginRepository" },
			detail: {
				operationId: "refreshAdminPluginRepository",
				summary: "Re-fetch the repository manifest immediately (bypasses the cache)",
				description: "Re-fetch the repository manifest immediately (bypasses the cache).",
			},
		},
	)
	.get("/plugin-catalog", async () => await adminPluginCatalogService.getCatalog(), {
		response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.pluginCatalog" },
		detail: {
			operationId: "getAdminPluginCatalog",
			summary: "Aggregated catalog across enabled repositories with per-plugin install status",
			description: "Aggregated catalog across enabled repositories with per-plugin install status.",
		},
	})
	.post("/plugins", async ({ body, actor }) => await adminPluginCatalogService.install(body, actor), {
		body: InstallCatalogPluginBodySchema,
		rateLimit: routeLimit("admin-plugin-install", 5),
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: InstallCatalogPluginResponseSchema },
		detail: {
			operationId: "createAdminPlugin",
			summary: "Download, checksum-verify and install (or upgrade) a plugin from a catalog repository, then enable it",
			description:
				"Download, checksum-verify and install (or upgrade) a plugin from a catalog repository, then enable it. Runs third-party code — admin only.",
		},
	})
	.post("/plugins/uploads/validate", async ({ body }) => await adminPluginCatalogService.validateUploadedArchive(body.file), {
		body: PluginArchiveUpload,
		rateLimit: routeLimit("admin-plugin-validate", 10),
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: PluginValidationResultSchema },
		detail: {
			operationId: "validateAdminPluginsUploads",
			summary: "Check a plugin archive without installing it",
			description:
				"Check an uploaded .zip / .tar / .tar.gz plugin archive without installing it: manifest, entry point, interface manifest, server floor, and what installing it would change. Read-only.",
		},
	})
	.post("/plugins/uploads", async ({ body, actor }) => await adminPluginCatalogService.installUploadedArchive(body.file, actor), {
		body: PluginArchiveUpload,
		rateLimit: routeLimit("admin-plugin-install-upload", 10),
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: InstallCatalogPluginResponseSchema },
		detail: {
			operationId: "createAdminPluginsUpload",
			summary: "Install (or upgrade) a plugin from an uploaded .zip / .tar / .tar.gz archive",
			description: "Install (or upgrade) a plugin from an uploaded .zip / .tar / .tar.gz archive. Runs third-party code — admin only.",
		},
	})
	.delete(
		"/plugins/:pluginId",
		async ({ params, body, actor }) => {
			if (body?.dryRun === true) return await adminPluginCatalogService.previewUninstall(params.pluginId);

			if (body?.confirm !== params.pluginId) {
				throw new DomainError("validation", "Uninstall must be confirmed with the plugin id", {
					code: "admin.plugin.uninstall_confirmation_required",
					params: { pluginId: params.pluginId },
				});
			}

			return await adminPluginCatalogService.uninstall(params.pluginId, actor);
		},
		{
			params: PluginIdParams,
			rateLimit: routeLimit("admin-plugin-uninstall", 10),
			body: UninstallPluginBodySchema,
			response: {
				...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND,
				200: t.Union([UninstallPluginPreviewSchema, t.Object({ success: t.Literal(true) })]),
			},
			detail: {
				operationId: "deleteAdminPlugin",
				summary: "Uninstall an installer-managed plugin: unload it, remove its directory, lockfile entry and stored data",
				description:
					"Uninstall an installer-managed plugin: unload it, remove its directory, lockfile entry and stored data. Pass dryRun: true to list the directories and data keys that would be removed; the real action requires confirm to equal the plugin id.",
			},
		},
	);
