import { eq, inArray } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";

/** The catalog columns a plugin is allowed to read, projected without relations. */
export interface PluginMetadataRow {
	id: string;
	type: "movie" | "tv_show";
	title: string;
	originalTitle: string | null;
	overview: string | null;
	tagline: string | null;
	releaseDate: string;
	status: string | null;
	contentRating: string | null;
}

export interface PluginMetadataPageParams {
	limit: number;
	offset: number;
}

/** Deterministic id ordering keeps offset pages stable without a full-table sort. */
export async function findPluginMetadataPage({ limit, offset }: PluginMetadataPageParams): Promise<PluginMetadataRow[]> {
	return await databaseFactory
		.getClient()
		.select({
			id: schema.metadata.id,
			type: schema.metadata.type,
			title: schema.metadata.title,
			originalTitle: schema.metadata.originalTitle,
			overview: schema.metadata.overview,
			tagline: schema.metadata.tagline,
			releaseDate: schema.metadata.releaseDate,
			status: schema.metadata.status,
			contentRating: schema.metadata.contentRating,
		})
		.from(schema.metadata)
		.orderBy(schema.metadata.id)
		.limit(limit)
		.offset(offset);
}

export interface PluginProviderLinkRow {
	metadataId: string;
	providerName: string;
	externalId: string;
}

/** Provider identities for one bounded page of titles. */
export async function findPluginProviderLinks(metadataIds: readonly string[]): Promise<PluginProviderLinkRow[]> {
	if (metadataIds.length === 0) return [];

	return await databaseFactory
		.getClient()
		.select({
			metadataId: schema.metadataProviders.metadataId,
			providerName: schema.providers.name,
			externalId: schema.providers.externalId,
		})
		.from(schema.metadataProviders)
		.innerJoin(schema.providers, eq(schema.providers.id, schema.metadataProviders.providerId))
		.where(inArray(schema.metadataProviders.metadataId, [...metadataIds]));
}
