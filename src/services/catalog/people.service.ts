import type { CreatePerson, PersonFilters, PersonSorting, PersonWithRelations, UpdatePerson } from "@reelvault/sdk/common";
import { imageProcessingService } from "@/modules/images/image-processing.service";
import { providerService } from "@/plugins/capabilities/provider.service";
import { peopleRepository } from "@/repositories/catalog/people.repository";
import { resolvePersonLanguage } from "@/services/catalog/metadata/providers/library-metadata-language.resolver";
import { assertFound } from "@/utils/errors/domain.errors";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { findFirstProviderResult, invalidateCatalogLists, runBulkItems } from "./catalog.utils";
import { DictionaryCrudService } from "./dictionary-crud.service";

class PeopleService extends DictionaryCrudService<
	PersonWithRelations,
	CreatePerson,
	UpdatePerson,
	PersonFilters,
	PersonSorting,
	typeof peopleRepository
> {
	constructor() {
		super("PeopleService", "Person", peopleRepository);
	}

	async refresh(personId: string, options: { forceImage?: boolean } = {}) {
		return await runSafely(this, "refresh", async () => {
			const person = await peopleRepository.findByIdRaw(personId);
			assertFound(person, "Person", personId);

			const providerLink = await peopleRepository.findFirstProviderLink(personId);
			const externalId = providerLink?.externalId;
			if (externalId) {
				// The biography follows the language of the library the person is mostly credited in, as titles do.
				const language = await resolvePersonLanguage(personId);
				const providerPerson = await providerService.fetchPerson(externalId, language);
				const match = findFirstProviderResult(providerPerson);

				if (match) {
					await peopleRepository.update({
						primaryId: person.id,
						values: {
							name: match.name || person.name,
							biography: match.biography ?? person.biography,
							birthday: match.birthday ?? person.birthday,
							gender: match.gender ?? person.gender,
							popularity: match.popularity ?? person.popularity,
						},
					});

					if (match.profilePath && (options.forceImage || !person.imageId)) {
						await imageProcessingService.processPerson(person.id, match.profilePath, options.forceImage);
					}
				}
			}

			invalidateCatalogLists();

			return await this.getById(personId);
		});
	}

	async refreshImage(personId: string) {
		return await this.refresh(personId, { forceImage: true });
	}

	/** Refreshes the listed people one after another, so provider calls stay sequential; each id reports its own outcome. */
	async refreshMany(personIds: string[]) {
		return await runSafely(
			this,
			"refreshMany",
			async () => await runBulkItems(personIds, (personId) => this.refresh(personId), "person.refresh_failed"),
		);
	}
}

export const peopleService = new PeopleService();
