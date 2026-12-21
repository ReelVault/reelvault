import type { CreateGenre, GenreFilters, GenreSorting, UpdateGenre } from "@reelvault/sdk/common";

import { genreRepository } from "@/repositories/catalog/genres.repository";
import type { WireEntityRow } from "@/repositories/catalog/named-entity-repository.factory";

import { DictionaryCrudService } from "./dictionary-crud.service";

class GenresService extends DictionaryCrudService<
	WireEntityRow<"genres">,
	CreateGenre,
	UpdateGenre,
	GenreFilters,
	GenreSorting,
	typeof genreRepository
> {
	constructor() {
		super("GenresService", "Genre", genreRepository);
	}
}

export const genresService = new GenresService();
