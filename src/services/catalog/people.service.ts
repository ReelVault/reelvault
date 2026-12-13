import type {
	CreatePerson,
	FieldsQuery,
	PaginatedResponse,
	PaginationQuery,
	PersonFilters,
	PersonSorting,
	PersonWithRelations,
	SelectFields,
	UpdatePerson,
} from "@reelvault/sdk/common";
import { imageProcessingService } from "@/modules/images/image-processing.service";
import { providerService } from "@/plugins/capabilities/provider.service";
import { peopleRepository } from "@/repositories/catalog/people.repository";
import type { ResourceActionContext } from "@/services/auth/permissions/resource-actions.service";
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

	/**
	 * The people route passes the include set it parsed: without `image` in
	 * it the repository skips the image batch it would only prune. Internal
	 * callers pass no set and keep the default (image loaded per `fields`).
	 */
	override async getAll<F extends string>(
		query?: PaginationQuery & FieldsQuery<F> & PersonFilters & PersonSorting,
		included?: ReadonlySet<string>,
	): Promise<PaginatedResponse<SelectFields<PersonWithRelations, F>>> {
		return await runSafely(
			this,
			"getAll",
			async () => await peopleRepository.findPage(query, included === undefined ? undefined : { includeImage: included.has("image") }),
		);
	}

	override async getById<F extends string>(
		id: string,
		query?: FieldsQuery<F>,
		_actionContext?: ResourceActionContext,
		included?: ReadonlySet<string>,
	): Promise<SelectFields<PersonWithRelations, F>> {
		return await runSafely(this, "getById", async () => {
			const item = await peopleRepository.findByIdForRead(
				id,
				query,
				included === undefined ? undefined : { includeImage: included.has("image") },
			);
			assertFound(item, this.entityName, id);

			return item;
		});
	}

	async refresh(personId: string, options: { forceImage?: boolean } = {}) {
		return await runSafely(this, "refresh", async () => {
			const person = await peopleRepository.findByIdRaw(personId);
			assertFound(person, "Person", personId);

			const externalId = person.providerExternalId;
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
