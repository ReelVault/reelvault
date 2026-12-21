import type {
	CollectionFilters,
	CollectionSorting,
	CollectionWithRelations,
	CreateCollection,
	FieldsQuery,
	Image,
	ResourceActions,
	SelectFields,
	UpdateCollection,
} from "@reelvault/sdk/common";

import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { collectionRepository } from "@/repositories/catalog/collections/collections.repository";
import { loadMetadataPreviews } from "@/repositories/catalog/collections/previews.reader";
import { imageRepository } from "@/repositories/images/images.repository";
import { IMAGE_WIRE_FIELDS, toWireImage } from "@/repositories/shared/wire-serialization.utils";
import { auditBeforeFields, recordAuditSafe, recordUpdateAudit } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { collectionActions, type ResourceActionContext, withActions } from "@/services/auth/permissions/resource-actions.service";
import { toMap } from "@/utils/array/array.utils";
import { assertFound, DomainError } from "@/utils/errors/domain.errors";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { invalidateCatalogLists } from "./catalog.utils";
import { DictionaryCrudService } from "./dictionary-crud.service";

const POSTER_IMAGE_FIELDS = parseFields({
	fields: IMAGE_WIRE_FIELDS,
});

class CollectionsService extends DictionaryCrudService<
	CollectionWithRelations,
	CreateCollection,
	UpdateCollection,
	CollectionFilters,
	CollectionSorting,
	typeof collectionRepository
> {
	constructor() {
		super("CollectionsService", "Collection", collectionRepository);
	}

	/**
	 * The detail read attaches server-owned actions; list rows keep the projected
	 * collection shape. The route passes its include set: providers and the
	 * member count are always pruned there, so they are not loaded, poster
	 * previews load only for `include=images` (its augment reuses them) and the
	 * action block is computed only when `include=actions` keeps it. Internal
	 * callers pass no set and keep the full fields-driven read.
	 */
	override async getById<F extends string>(
		collectionId: string,
		query?: FieldsQuery<F>,
		actionContext?: ResourceActionContext,
		included?: ReadonlySet<string>,
	): Promise<SelectFields<CollectionWithRelations, F>> {
		return await runSafely(this, "getById", async () => {
			let relations: { includeProviders: boolean; includeMetadataCount: boolean; includePosterImages: boolean } | undefined;
			if (included !== undefined) {
				relations = {
					includeProviders: included.has("providers"),
					includeMetadataCount: included.has("metadataCount"),
					includePosterImages: included.has("images"),
				};
			}
			const collection = await collectionRepository.findByIdForRead(collectionId, query, relations);
			assertFound(collection, "Collection", collectionId);

			let actions: ResourceActions | undefined;
			if (actionContext !== undefined && (included === undefined || included.has("actions"))) actions = collectionActions(actionContext);

			return withActions(collection, actions);
		});
	}

	/**
	 * The collection's images for `include=images`: its ranked member posters
	 * (the same previews the list rows carry), in the attribute-group shape a
	 * title's images use. A collection without member posters carries no entries.
	 * Callers that already read the collection pass its `posterImages` and no
	 * second read happens; without them only the poster previews are read (the
	 * preview map has no entry for a missing collection, which refuses here).
	 */
	async getImages(
		collectionId: string,
		knownPosterImages?: ReadonlyArray<{ imageId: string }>,
	): Promise<Array<{ imageType: string; data: Image | null }>> {
		return await runSafely(this, "getImages", async () => {
			let posterImages: ReadonlyArray<{ imageId: string }>;
			if (knownPosterImages === undefined) {
				const previews = await loadMetadataPreviews([collectionId], undefined, { withCounts: true, withPosters: true });
				const preview = previews.get(collectionId);
				assertFound(preview, "Collection", collectionId);
				posterImages = preview.posterImages;
			} else {
				posterImages = knownPosterImages;
			}
			if (posterImages.length === 0) return [];

			const imagesById = toMap(
				await imageRepository.findByIds({ ids: posterImages.map((poster) => poster.imageId), fields: POSTER_IMAGE_FIELDS }),
				(image) => image.id,
			);

			return posterImages.map((poster) => {
				const image = imagesById.get(poster.imageId);
				let data: Image | null = null;
				if (image) {
					data = toWireImage(image);
				}

				return { imageType: "poster", data };
			});
		});
	}

	override async create<F extends string>(
		body: CreateCollection,
		query?: FieldsQuery<F>,
		context?: AdminAuditContext,
	): Promise<SelectFields<CollectionWithRelations, F>> {
		return await runSafely(this, "create", async () => {
			const name = this.normalizeName(body.name);
			// awaits: sequential — the name is checked before the collection is created
			await this.assertNameAvailable(name);
			const result = await collectionRepository.createAndRead({ ...body, name }, query);
			assertFound(result, "Collection", body.name);
			invalidateCatalogLists();

			recordAuditSafe(
				{
					action: "create",
					resourceType: "collection",
					resourceId: result.id,
					after: result,
					context,
				},
				this.logger,
			);

			return result;
		});
	}

	override async update<F extends string>(
		collectionId: string,
		body: UpdateCollection,
		query?: FieldsQuery<F>,
		context?: AdminAuditContext,
	): Promise<SelectFields<CollectionWithRelations, F>> {
		return await runSafely(this, "update", async () => {
			const before = await collectionRepository.findByIdForRead(collectionId, auditBeforeFields(body, query));
			assertFound(before, "Collection", collectionId);

			let updatedBody = body;
			if (body.name !== undefined) {
				const normalizedName = this.normalizeName(body.name);
				updatedBody = { ...body, name: normalizedName };
				await this.assertNameAvailable(normalizedName, collectionId);
			}

			const result = await collectionRepository.updateAndRead(collectionId, updatedBody, query);
			assertFound(result, "Collection", collectionId);
			invalidateCatalogLists();
			recordUpdateAudit(this.logger, {
				resourceType: "collection",
				resourceId: collectionId,
				before,
				after: result,
				context,
			});

			return result;
		});
	}

	async updateManualOrder(collectionId: string, metadataIds: string[], context?: AdminAuditContext): Promise<{ success: boolean }> {
		return await runSafely(this, "updateManualOrder", async () => {
			const collection = await collectionRepository.findByIdForRead(collectionId);
			assertFound(collection, "Collection", collectionId);
			if (metadataIds.length === 0)
				throw new DomainError("validation", "Manual order requires at least one metadata item", { code: "collections.items_required" });

			await collectionRepository.updateManualOrder({ collectionId, metadataIds });
			invalidateCatalogLists();

			recordAuditSafe(
				{
					action: "update",
					resourceType: "collection_order",
					resourceId: collectionId,
					after: { metadataIds },
					context,
				},
				this.logger,
			);

			return { success: true };
		});
	}

	override async delete(collectionId: string, context?: AdminAuditContext): Promise<{ success: boolean }> {
		return await runSafely(this, "delete", async () => {
			// awaits: sequential — the collection must exist before it is deleted
			await this.getById(collectionId, { fields: "id" });

			await collectionRepository.delete({ primaryId: collectionId });
			invalidateCatalogLists();

			recordAuditSafe(
				{
					action: "delete",
					resourceType: "collection",
					resourceId: collectionId,
					context,
				},
				this.logger,
			);

			return { success: true };
		});
	}

	/** Names are stored trimmed; a blank name is refused. */
	private normalizeName(name: string): string {
		const normalized = name.trim();
		if (!normalized) throw new DomainError("validation", "Collection name cannot be empty", { code: "collections.name_required" });

		return normalized;
	}

	private async assertNameAvailable(name: string, excludeId?: string): Promise<void> {
		const existing = await collectionRepository.findByName(name);
		if (existing && existing.id !== excludeId) {
			throw new DomainError("conflict", `Collection with name "${name}" already exists`, { code: "collections.name_conflict" });
		}
	}
}

export const collectionsService = new CollectionsService();
