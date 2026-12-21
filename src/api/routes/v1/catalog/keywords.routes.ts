import { KeywordFiltersSchema, KeywordSchema, KeywordSortingSchema } from "@reelvault/sdk/common";

import { createCatalogResourceRoutes } from "@/api/routes/v1/shared/create-catalog-resource.routes";
import { KeywordIdParams } from "@/api/schemas/common/route-params.schema";
import { keywordsService } from "@/services/catalog/keywords.service";

export const keywordsRoutes = createCatalogResourceRoutes({
	prefix: "/keywords",
	tag: "Keywords",
	name: "keyword",
	service: keywordsService,
	entity: KeywordSchema,
	filters: KeywordFiltersSchema,
	sorting: KeywordSortingSchema,
	params: KeywordIdParams,
	cacheMaxAge: { list: 120, detail: 120 },
	descriptions: {
		list: "Retrieve a paginated list of all keywords used for metadata tagging.",
		detail: "Retrieve information about a specific keyword by its ID.",
	},
	summaries: { list: "List keywords", detail: "Read one keyword" },
	operationIds: { list: "listKeywords", detail: "getKeyword" },
});
