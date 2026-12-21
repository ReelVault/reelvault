import {
	COMPANY_METADATA_DEFAULT_LIMIT,
	COMPANY_METADATA_MAX_LIMIT,
	type CompanyFilters,
	type CompanySorting,
	type CreateCompany,
	type Metadata,
	type UpdateCompany,
} from "@reelvault/sdk/common";

import { companiesRepository } from "@/repositories/catalog/companies.repository";
import type { WireEntityRow } from "@/repositories/catalog/named-entity-repository.factory";
import type { MetadataNewContentFields } from "@/repositories/catalog/new-content.mapper";
import { contentRatingPolicyForProfile } from "@/services/users/ratings/content-rating.service";
import { clamp } from "@/utils/math/math.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { DictionaryCrudService } from "./dictionary-crud.service";

class CompaniesService extends DictionaryCrudService<
	WireEntityRow<"companies">,
	CreateCompany,
	UpdateCompany,
	CompanyFilters,
	CompanySorting,
	typeof companiesRepository
> {
	constructor() {
		super("CompaniesService", "Company", companiesRepository);
	}

	async getMetadata(
		companyId: string,
		limit = COMPANY_METADATA_DEFAULT_LIMIT,
		profileId?: string,
	): Promise<Array<Metadata & MetadataNewContentFields>> {
		return await runSafely(this, "getMetadata", async () => {
			const [, contentRatingPolicy] = await Promise.all([
				this.getById(companyId, { fields: "id" }),
				contentRatingPolicyForProfile(profileId),
			]);

			return await this.repository.findMetadata({
				companyId,
				limit: clamp(limit, 1, COMPANY_METADATA_MAX_LIMIT),
				...(contentRatingPolicy ? { contentRatingPolicy } : {}),
			});
		});
	}
}

export const companiesService = new CompaniesService();
