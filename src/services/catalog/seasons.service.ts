import type { Image, Season, SeasonFilters, SeasonSorting } from "@reelvault/sdk/common";
import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { seasonsRepository } from "@/repositories/catalog/seasons.repository";
import { imageRepository } from "@/repositories/images/images.repository";
import { assertFound } from "@/utils/errors/domain.errors";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { DictionaryReadService } from "./dictionary-crud.service";

class SeasonsService extends DictionaryReadService<Season, SeasonFilters, SeasonSorting, typeof seasonsRepository> {
	constructor() {
		super("SeasonsService", "Season", seasonsRepository);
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
	 * carries no entries.
	 */
	async getImages(seasonId: string): Promise<Array<{ imageType: string; data: Image | null }>> {
		return await runSafely(this, "getImages", async () => {
			const season = await seasonsRepository.findByPrimaryId({
				primaryId: seasonId,
				fields: parseFields({ fields: "id,imageId" }),
			});
			assertFound(season, "Season", seasonId);
			if (season.imageId === null) return [];

			const image = await imageRepository.findById({
				primaryId: season.imageId,
				fields: parseFields({
					fields: "id,stableKey,localPath,contentType,width,height,fileSize,optimizationVersion,createdAt,updatedAt",
				}),
			});

			let data: Image | null = null;
			if (image) {
				data = { ...image, createdAt: image.createdAt.toISOString(), updatedAt: image.updatedAt.toISOString() };
			}

			return [{ imageType: "poster", data }];
		});
	}
}

export const seasonsService = new SeasonsService();
