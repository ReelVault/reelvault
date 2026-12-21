import type { FieldsQuery, Image, Page, PaginationQuery, Season, SeasonFilters, SeasonSorting, SelectFields } from "@reelvault/sdk/common";

import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { seasonsRepository } from "@/repositories/catalog/seasons.repository";
import { imageRepository } from "@/repositories/images/images.repository";
import { IMAGE_WIRE_FIELDS, toWireImage } from "@/repositories/shared/wire-serialization.utils";
import type { ResourceActionContext } from "@/services/auth/permissions/resource-actions.service";
import { contentRatingPolicyForProfile } from "@/services/users/ratings/content-rating.service";
import { assertFound } from "@/utils/errors/domain.errors";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { DictionaryReadService } from "./dictionary-crud.service";

type SeasonListQuery<F extends string> = PaginationQuery & FieldsQuery<F> & SeasonFilters & SeasonSorting;

class SeasonsService extends DictionaryReadService<Season, SeasonFilters, SeasonSorting, typeof seasonsRepository> {
	constructor() {
		super("SeasonsService", "Season", seasonsRepository);
	}

	override async getAll<F extends string>(
		query?: SeasonListQuery<F>,
		_included?: ReadonlySet<string>,
		profileId?: string,
	): Promise<Page<SelectFields<Season, F>>> {
		return await runSafely(this, "getAll", async () => {
			const policy = await contentRatingPolicyForProfile(profileId);
			if (policy === undefined) return await seasonsRepository.findPage(query);

			return await seasonsRepository.findPage(query, { contentRatingPolicy: policy });
		});
	}

	override async getById<F extends string>(
		id: string,
		query?: FieldsQuery<F>,
		_actionContext?: ResourceActionContext,
		_included?: ReadonlySet<string>,
		profileId?: string,
	): Promise<SelectFields<Season, F>> {
		return await runSafely(this, "getById", async () => {
			const policy = await contentRatingPolicyForProfile(profileId);
			const item = await seasonsRepository.findByIdForRead(id, query, policy);
			assertFound(item, this.entityName, id);

			return item;
		});
	}

	/**
	 * The first `limit` seasons of a title plus whether another page exists,
	 * without paying for a page total nobody reads.
	 */
	async getFirstPageByMetadataId(metadataId: string, limit: number) {
		return await runSafely(
			this,
			"getFirstPageByMetadataId",
			async () => await seasonsRepository.findFirstPageByMetadataId(metadataId, limit),
		);
	}

	/**
	 * The season row's own images for `include=images`: its one poster (`imageId`),
	 * in the attribute-group shape a title's images use. A season with no poster
	 * carries no entries. Callers that already read the season pass its `imageId`
	 * (null included) and no second read happens; without it the row is read
	 * here, which is what a `fields` projection that dropped `imageId` needs.
	 */
	async getImages(seasonId: string, knownImageId?: string | null): Promise<Array<{ imageType: string; data: Image | null }>> {
		return await runSafely(this, "getImages", async () => {
			let imageId = knownImageId;
			if (imageId === undefined) {
				const season = await seasonsRepository.findByPrimaryId({
					primaryId: seasonId,
					fields: parseFields({ fields: "id,imageId" }),
				});
				assertFound(season, "Season", seasonId);
				imageId = season.imageId;
			}
			if (imageId === null) return [];

			const image = await imageRepository.findById({
				primaryId: imageId,
				fields: parseFields({
					fields: IMAGE_WIRE_FIELDS,
				}),
			});

			let data: Image | null = null;
			if (image) {
				data = toWireImage(image);
			}

			return [{ imageType: "poster", data }];
		});
	}
}

export const seasonsService = new SeasonsService();
