import {
	COMPANY_METADATA_MAX_LIMIT,
	CompanyFiltersSchema,
	CompanySchema,
	CompanySortingSchema,
	MetadataWithNewContentSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";

import { cached } from "@/api/middleware/cache/response-cache.middleware";
import { createCatalogResourceRoutes } from "@/api/routes/v1/shared/create-catalog-resource.routes";
import { ClampedNumeric, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { CompanyIdParams } from "@/api/schemas/common/route-params.schema";
import { companiesService } from "@/services/catalog/companies.service";

export const companiesRoutes = createCatalogResourceRoutes({
	prefix: "/companies",
	tag: "Companies",
	name: "company",
	service: companiesService,
	entity: CompanySchema,
	filters: CompanyFiltersSchema,
	sorting: CompanySortingSchema,
	params: CompanyIdParams,
	cacheMaxAge: { list: 120, detail: 120 },
	descriptions: {
		list: "Retrieve a paginated list of all production companies.",
		detail: "Retrieve information about a specific production company by its ID.",
	},
	summaries: { list: "List production companies", detail: "Read one production company" },
	operationIds: { list: "listCompanies", detail: "getCompany" },
}).get(
	"/:companyId/metadata",
	async ({ params, query, profile }) => await companiesService.getMetadata(params.companyId, query.limit, profile?.id),
	{
		params: CompanyIdParams,
		query: t.Object({ limit: t.Optional(ClampedNumeric(1, COMPANY_METADATA_MAX_LIMIT)) }),
		response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: t.Array(MetadataWithNewContentSchema) },
		...cached({ maxAge: 60, private: true }),
		detail: {
			operationId: "listCompanyMetadata",
			summary: "List catalog titles associated with a production company",
			description: "List catalog titles associated with a production company.",
		},
	},
);
