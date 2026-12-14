import type { CompanyFilters, CompanySorting, CreateCompany, Metadata, UpdateCompany } from "@reelvault/sdk/common";
import { companiesRepository } from "@/repositories/catalog/companies.repository";
import type { WireEntityRow } from "@/repositories/catalog/named-entity-repository.factory";
import type { MetadataNewContentFields } from "@/repositories/catalog/new-content.mapper";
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

	async getMetadata(companyId: string, limit = 100): Promise<Array<Metadata & MetadataNewContentFields>> {
		return await runSafely(this, "getMetadata", async () => {
			await this.getById(companyId, { fields: "id" });

			return await this.repository.findMetadata({
				companyId,
				limit: clamp(limit, 1, 100),
			});
		});
	}
}

export const companiesService = new CompaniesService();
