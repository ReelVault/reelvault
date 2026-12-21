import type { CreateKeyword, KeywordFilters, KeywordSorting, UpdateKeyword } from "@reelvault/sdk/common";

import { keywordsRepository } from "@/repositories/catalog/keywords.repository";
import type { WireEntityRow } from "@/repositories/catalog/named-entity-repository.factory";

import { DictionaryCrudService } from "./dictionary-crud.service";

class KeywordsService extends DictionaryCrudService<
	WireEntityRow<"keywords">,
	CreateKeyword,
	UpdateKeyword,
	KeywordFilters,
	KeywordSorting,
	typeof keywordsRepository
> {
	constructor() {
		super("KeywordsService", "Keyword", keywordsRepository);
	}
}

export const keywordsService = new KeywordsService();
