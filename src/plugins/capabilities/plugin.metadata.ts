import type { ExternalIdentity, MetadataItem } from "@reelvault/sdk/common";
import type { MetadataAvailability, ProviderMediaType } from "@reelvault/sdk/plugin";
import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { pluginMetadataData } from "@/services/plugins/plugin-data.service";
import { createLogger } from "@/utils/logging/logger.utils";
import { clamp } from "@/utils/math/math.utils";

/** Bounds for the plugin catalog page: no plugin may walk the whole table in one call. */
export const PLUGIN_METADATA_MAX_LIMIT = 200;
export const PLUGIN_METADATA_DEFAULT_LIMIT = 50;

export const pluginMetadataService = {
	serviceName: "PluginMetadataService",
	logger: createLogger("PluginMetadataService"),

	async get(metadataId: string): Promise<MetadataItem | null> {
		const [metadata, contentRating] = await Promise.all([
			pluginMetadataData.findById({
				primaryId: metadataId,
				fields: parseFields({ fields: "id,type,title,originalTitle,overview,tagline,releaseDate,status,providers" }),
			}),
			pluginMetadataData.findContentRating(metadataId),
		]);
		if (!metadata) return null;

		return {
			id: metadata.id,
			type: metadata.type,
			title: metadata.title,
			originalTitle: metadata.originalTitle ?? undefined,
			overview: metadata.overview ?? undefined,
			tagline: metadata.tagline ?? undefined,
			releaseDate: metadata.releaseDate,
			status: metadata.status ?? undefined,
			contentRating: contentRating ?? null,
			externalIds: metadata.providers.map((provider) => ({
				providerId: provider.name,
				entityType: metadata.type,
				externalId: provider.externalId,
			})),
		};
	},

	async list(options: { limit?: number; offset?: number } = {}): Promise<MetadataItem[]> {
		// NaN must not reach clamp: every Math.* of NaN is NaN, so it would slip
		// past the cap and bind as LIMIT NULL in SQLite — no limit at all.
		const requestedLimit = options.limit ?? PLUGIN_METADATA_DEFAULT_LIMIT;
		const limit = clamp(
			Math.trunc(Number.isNaN(requestedLimit) ? PLUGIN_METADATA_DEFAULT_LIMIT : requestedLimit),
			1,
			PLUGIN_METADATA_MAX_LIMIT,
		);
		const requestedOffset = options.offset ?? 0;
		const offset = Number.isFinite(requestedOffset) ? Math.max(0, Math.trunc(requestedOffset)) : 0;
		const rows = await pluginMetadataData.findPluginPage({ limit, offset });
		const links = await pluginMetadataData.findPluginProviderLinks(rows.map((row) => row.id));
		const typeByMetadataId = new Map(rows.map((row) => [row.id, row.type]));
		const externalIds = new Map<string, ExternalIdentity[]>();
		for (const link of links) {
			const entityType = typeByMetadataId.get(link.metadataId);
			if (!entityType) continue;

			const identities = externalIds.get(link.metadataId) ?? [];
			identities.push({ providerId: link.providerName, entityType, externalId: link.externalId });
			externalIds.set(link.metadataId, identities);
		}

		return rows.map((row) => ({
			id: row.id,
			type: row.type,
			title: row.title,
			originalTitle: row.originalTitle ?? undefined,
			overview: row.overview ?? undefined,
			tagline: row.tagline ?? undefined,
			releaseDate: row.releaseDate,
			status: row.status ?? undefined,
			contentRating: row.contentRating ?? null,
			externalIds: externalIds.get(row.id) ?? [],
		}));
	},

	async findByExternalId(providerId: string, externalId: string, type: ProviderMediaType): Promise<MetadataAvailability | null> {
		const [match] = await pluginMetadataService.findManyByExternalIds(providerId, [externalId], type);

		return match ?? null;
	},

	async findManyByExternalIds(
		providerId: string,
		externalIds: readonly string[],
		type: ProviderMediaType,
	): Promise<MetadataAvailability[]> {
		const rows = await pluginMetadataData.findByProviderExternalIds({
			providerName: providerId,
			entityType: type,
			externalIds,
		});

		return rows.map((row) => ({
			externalId: row.externalId,
			metadataId: row.metadata.id,
			title: row.metadata.title,
			type: row.metadata.type,
			hasFiles: row.fileCount > 0,
			fileCount: row.fileCount,
		}));
	},
};
