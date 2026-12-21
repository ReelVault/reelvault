import type { CompanyFilters, CompanySorting, Metadata } from "@reelvault/sdk/common";
import { and, desc, eq } from "drizzle-orm";

import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { filterLike } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import type { QueryMap } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { buildContentRatingPolicyFilter, type ContentRatingPolicyFilter } from "@/repositories/catalog/metadata-filters.utils";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";

import { defineNamedEntityRepository } from "./named-entity-repository.factory";
import { type MetadataNewContentFields, withNewContentFields } from "./new-content.mapper";

const companies = defineTableAccess("companies", { primaryKeyColumn: "id" });
const companyProviders = defineTableAccess("companyProviders", { primaryKeyColumn: "companyId" });

export const companyQueryMap: QueryMap<CompanyFilters, CompanySorting> = {
	filters: { name: (value: string) => filterLike(schema.companies.name, value) },
	orderBy: { name: schema.companies.name, createdAt: schema.companies.createdAt, updatedAt: schema.companies.updatedAt },
	defaults: { sortBy: "name", sortOrder: "asc" },
};

const repository = defineNamedEntityRepository({
	table: schema.companies,
	entity: companies,
	providerEntity: companyProviders,
	entityType: "company",
	entityLabel: "companies",
	queryMap: companyQueryMap,
	insertProviderLinks: async (links, tx) => {
		await companyProviders.insert({ values: links.map(({ entityId, providerId }) => ({ companyId: entityId, providerId })), tx });
	},
	insertMetadataLinks: async ({ metadataId, entityIds, tx }) => {
		await metadataRepository.insertCompanies({ values: entityIds.map((companyId) => ({ metadataId, companyId })), tx });
	},
});

/** Metadata rows associated with a company, most popular first. */
async function findMetadata({
	companyId,
	limit,
	contentRatingPolicy,
}: {
	companyId: string;
	limit: number;
	contentRatingPolicy?: ContentRatingPolicyFilter | undefined;
}): Promise<Array<Metadata & MetadataNewContentFields>> {
	const where = and(
		eq(schema.metadataCompanies.companyId, companyId),
		contentRatingPolicy ? buildContentRatingPolicyFilter(contentRatingPolicy) : undefined,
	);
	const rows = await databaseFactory
		.getClient()
		.select({ metadata: schema.metadata })
		.from(schema.metadataCompanies)
		.innerJoin(schema.metadata, eq(schema.metadata.id, schema.metadataCompanies.metadataId))
		.where(where)
		.orderBy(desc(schema.metadata.popularity), desc(schema.metadata.createdAt))
		.limit(limit);

	const windowDays = systemSettingsStore.get("catalog.newContentWindowDays");
	const nowMs = Date.now();

	return rows.map((row) =>
		withNewContentFields(
			{ ...row.metadata, createdAt: row.metadata.createdAt.toISOString(), updatedAt: row.metadata.updatedAt.toISOString() },
			row.metadata,
			windowDays,
			nowMs,
		),
	);
}

export const companiesRepository = { ...repository, findMetadata };
