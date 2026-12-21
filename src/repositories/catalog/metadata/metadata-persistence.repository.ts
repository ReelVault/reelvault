import type { ProviderEpisodeResult, ProviderMetadataResult, ProviderSeasonResult } from "@reelvault/sdk/plugin";
import { and, eq, inArray, ne, or } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { forEachChunked, mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { runInTransaction } from "@/integrations/drizzle-orm/query/transaction.utils";
import { toMetadataValues } from "@/integrations/drizzle-orm/utils/metadata-values.mapper";
import { createLocalStableKey, createProviderStableKey } from "@/integrations/drizzle-orm/utils/stable-key.utils";
import { titleSortKey } from "@/integrations/drizzle-orm/utils/title-sort-key.utils";
import { collectionRepository } from "@/repositories/catalog/collections/collections.repository";
import { companiesRepository } from "@/repositories/catalog/companies.repository";
import { episodesRepository } from "@/repositories/catalog/episodes.repository";
import { genreRepository } from "@/repositories/catalog/genres.repository";
import { keywordsRepository } from "@/repositories/catalog/keywords.repository";
import { peopleRepository } from "@/repositories/catalog/people.repository";
import { seasonsRepository } from "@/repositories/catalog/seasons.repository";
import { unique } from "@/utils/array/array.utils";
import { clamp } from "@/utils/math/math.utils";
import { isValidRating } from "@/utils/media/media-metadata.utils";

import { refreshCastOrder } from "./cast-order.writer";
import { metadataExternalIdsRepository } from "./metadata-external-ids.repository";
import { metadataMergeRepository } from "./metadata-merge.repository";
import { applyMetadataStatsChange, readMetadataStatsRow } from "./metadata-stats.repository";
import { logger } from "./metadata-tables.utils";
import { metadataRepository } from "./metadata.repository";
import { refreshRatingValue } from "./rating-value.writer";
import { findUnchangedRelations, isRelationLocked, type LockedRelation } from "./unchanged-relations.reader";

/** Person images the credit import attaches to a title. */
type MetadataPersonImages = Awaited<ReturnType<typeof peopleRepository.processMetadataCredits>>["personImages"];

const RELATION_DELETES: Record<LockedRelation, (metadataId: string, tx: DatabaseTransaction) => Promise<unknown>> = {
	cast: (metadataId, tx) => metadataRepository.deleteCast({ where: eq(schema.metadataCast.metadataId, metadataId), tx }),
	crew: (metadataId, tx) => metadataRepository.deleteCrew({ where: eq(schema.metadataCrew.metadataId, metadataId), tx }),
	genres: (metadataId, tx) => metadataRepository.deleteGenres({ where: eq(schema.metadataGenres.metadataId, metadataId), tx }),
	keywords: (metadataId, tx) => metadataRepository.deleteKeywords({ where: eq(schema.metadataKeywords.metadataId, metadataId), tx }),
	companies: (metadataId, tx) => metadataRepository.deleteCompanies({ where: eq(schema.metadataCompanies.metadataId, metadataId), tx }),
	collections: (metadataId, tx) =>
		metadataRepository.deleteCollections({ where: eq(schema.metadataCollections.metadataId, metadataId), tx }),
	// No rating-value refresh here: every caller processes the ratings right
	// after this delete, and that pass refreshes the derived value once from the
	// final rows (a refresh here would be overwritten in the same transaction).
	ratings: (metadataId, tx) => metadataRepository.deleteRatings({ where: eq(schema.metadataRatings.metadataId, metadataId), tx }),
};

const ALL_METADATA_RELATIONS: readonly LockedRelation[] = ["cast", "crew", "genres", "keywords", "companies", "collections", "ratings"];

class MetadataPersistenceRepository {
	async createProviderMetadata({
		type,
		providerName,
		providers,
		metadata,
		matchScore,
	}: {
		type: "movie" | "tv_show";
		providerName: string;
		providers?: ReadonlyArray<{ providerId: string; externalId: string }> | undefined;
		metadata: ProviderMetadataResult;
		matchScore?: number | undefined;
	}) {
		const { linkedProviders, ...metadataResult } = await databaseFactory.transaction(
			async (tx) => {
				const result = await metadataRepository.findOrCreateMetadata({
					type,
					results: metadata,
					providerName,
					providers: providers?.map((provider) => ({ name: provider.providerId, externalId: provider.externalId })),
					matchScore,
					tx,
					mergeConflict: async (targetId, sourceId) => await metadataMergeRepository.merge(targetId, sourceId, type),
				});
				let personImages: MetadataPersonImages = [];
				if (result.created) {
					personImages = await this.createMetadataRelations(result.metadata.id, providerName, metadata, tx);
				}

				return { ...result, personImages };
			},
			{ immediate: true },
		);
		// After the commit: a log record inside the transaction would extend the
		// BEGIN IMMEDIATE write-lock hold, and a rolled-back write must not report
		// a provider link that was never stored.
		if (linkedProviders.length > 0) {
			logger.info("Metadata linked to providers", { metadataId: metadataResult.metadata.id, providers: linkedProviders });
		}

		return metadataResult;
	}

	async rematchProviderMetadata({
		metadataId,
		type,
		providerName,
		metadata,
		matchScore,
		lockedFields,
	}: {
		metadataId: string;
		type: "movie" | "tv_show";
		providerName: string;
		metadata: ProviderMetadataResult;
		matchScore?: number | undefined;
		/** Locked fields keep their stored values and relation rows. */
		lockedFields?: readonly string[] | undefined;
	}) {
		const locked = new Set(lockedFields ?? []);
		return await databaseFactory.transaction(
			async (tx) => {
				const stableKey = createProviderStableKey({ providerName, entityType: type, externalId: metadata.externalId });

				const conflicting = await tx
					.select({ id: schema.metadata.id })
					.from(schema.metadata)
					.where(
						and(
							ne(schema.metadata.id, metadataId),
							or(
								and(
									eq(schema.metadata.title, metadata.title),
									eq(schema.metadata.type, type),
									eq(schema.metadata.releaseDate, metadata.releaseDate),
								),
								eq(schema.metadata.stableKey, stableKey),
							),
						),
					);

				// Route every conflict through the merge path: it repoints movie/
				// episode ids BEFORE deleting the duplicate metadata, so the FK
				// cascade cannot delete the just-repointed media files (and their
				// progress/history/markers) along with the duplicate's movie row.
				for (const conflict of conflicting) {
					await metadataMergeRepository.merge(metadataId, conflict.id, type);
				}

				const before = await readMetadataStatsRow(metadataId, tx);
				const unlockedValues = toUnlockedMetadataValues(toMetadataValues(metadata, providerName, matchScore ?? 1.0), locked);
				// The sort keys ride this same UPDATE as plain JS values: a locked
				// title keeps the stored one, and the stored sort-title override
				// (never provider-written) decides the sort key, falling back to
				// the title. The derived-column backfill repairs any drift.
				const nextTitle = unlockedValues.title ?? before?.title ?? metadata.title;
				const nextSortTitle = before?.sortTitle ?? null;
				const [after] = await databaseFactory
					.getClient({ tx })
					.update(schema.metadata)
					.set({
						stableKey,
						...unlockedValues,
						titleKey: titleSortKey(nextTitle),
						sortTitleKey: titleSortKey(nextSortTitle ?? nextTitle),
						popularity: metadata.popularity ?? 0,
						updatedAt: new Date(),
					})
					.where(eq(schema.metadata.id, metadataId))
					.returning({
						type: schema.metadata.type,
						matchScore: schema.metadata.matchScore,
						hasMissingTranslation: schema.metadata.hasMissingTranslation,
					});
				await applyMetadataStatsChange(before, after, tx);

				await metadataExternalIdsRepository.replace(metadataId, { [providerName]: metadata.externalId }, tx);

				await metadataRepository.deleteProviders({ where: eq(schema.metadataProviders.metadataId, metadataId), tx });
				// Same link path the create/merge flows use — one provider identity scheme.
				await metadataRepository.linkProviders(metadataId, type, [{ name: providerName, externalId: metadata.externalId }], tx);

				await this.deleteUnlockedRelations(metadataId, locked, tx, ALL_METADATA_RELATIONS);

				const personImages = await this.createMetadataRelations(metadataId, providerName, metadata, tx, {
					locked,
					castReset: !isRelationLocked(locked, "cast"),
					creditsCleared: true,
				});

				return { personImages };
			},
			{ immediate: true },
		);
	}

	async syncCredits(
		metadataId: string,
		providerName: string,
		metadata: ProviderMetadataResult,
		lockedFields?: readonly string[],
	): Promise<Array<{ personId: string; url: string }>> {
		const lockedSet = new Set(lockedFields ?? []);
		const isCastLocked = lockedSet.has("cast");
		const isCrewLocked = lockedSet.has("crew");

		if (isCastLocked && isCrewLocked) {
			return [];
		}

		return await databaseFactory.transaction(async (tx) => {
			const { castChanged, personImages } = await peopleRepository.processMetadataCredits({
				metadataId,
				providerName,
				cast: metadata.cast,
				crew: metadata.crew,
				castLocked: isCastLocked,
				crewLocked: isCrewLocked,
				tx,
			});
			// Refresh only when the cast rows changed. The skipped refresh also
			// loses its drift self-heal for a stale stored order under unchanged
			// cast rows; the boot backfill repairs it and `db:check` reports it.
			if (castChanged) await refreshCastOrder([metadataId], tx);

			return personImages;
		});
	}

	async syncMetadataRelations(
		metadataId: string,
		providerName: string,
		metadata: ProviderMetadataResult,
		lockedFields?: readonly string[],
	): Promise<void> {
		const lockedSet = new Set(lockedFields ?? []);

		await databaseFactory.transaction(async (tx) => {
			// Relations whose stored rows already match the incoming payload are
			// kept as-is: deleting and reinserting them would rewrite the same
			// rows on every unchanged refresh.
			const unchanged = await findUnchangedRelations(metadataId, metadata, toRatingRows(metadataId, providerName, metadata), lockedSet, tx);
			const effectiveLocked = new Set([...lockedSet, ...unchanged]);
			await this.deleteUnlockedRelations(metadataId, effectiveLocked, tx, ["genres", "keywords", "companies", "collections", "ratings"]);
			// The changed-ratings path refreshes the rating value inside
			// processMetadataRelations. Unchanged ratings skip that refresh:
			// the lost drift self-heal is covered by the boot backfill, which
			// repairs a stale value, and by `db:check`, which reports it.
			await this.processMetadataRelations(metadataId, providerName, metadata, tx, effectiveLocked);
		});
	}

	/** Links an additional provider to an existing metadata entry without replacing the current primary provider. */
	async linkProvider(metadataId: string, type: "movie" | "tv_show", providerName: string, externalId: string): Promise<void> {
		await metadataRepository.linkProviders(metadataId, type, [{ name: providerName, externalId }]);
	}

	/** Replaces a title's whole tag (keyword) set with plain local names, in one transaction. */
	async replaceKeywords(metadataId: string, names: readonly string[], tx?: DatabaseTransaction): Promise<void> {
		await runInTransaction(tx, async (runTx) => {
			await metadataRepository.deleteKeywords({ where: eq(schema.metadataKeywords.metadataId, metadataId), tx: runTx });
			const distinctNames = unique(names);
			if (distinctNames.length === 0) return;

			const client = databaseFactory.getClient({ tx: runTx });
			const now = new Date();
			// One INSERT ... ON CONFLICT DO NOTHING RETURNING per chunk creates the
			// missing keyword rows; the stable key mirrors findOrCreateByName's.
			const inserted = await mapChunked(distinctNames, (chunk) =>
				client
					.insert(schema.keywords)
					.values(
						chunk.map((name) => ({
							id: Bun.randomUUIDv7(),
							stableKey: createLocalStableKey({ namespace: "keyword", value: name }),
							name,
							createdAt: now,
							updatedAt: now,
						})),
					)
					.onConflictDoNothing()
					.returning({ id: schema.keywords.id, name: schema.keywords.name }),
			);

			const createdNames = new Set(inserted.map((row) => row.name));
			const missingNames = distinctNames.filter((name) => !createdNames.has(name));
			let existing = inserted;
			if (missingNames.length > 0) {
				existing = await mapChunked(missingNames, (chunk) =>
					client
						.select({ id: schema.keywords.id, name: schema.keywords.name })
						.from(schema.keywords)
						.where(inArray(schema.keywords.name, chunk)),
				);
			}

			const idsByName = new Map([...inserted, ...existing].map((row) => [row.name, row.id]));
			const junctionRows = distinctNames.flatMap((name) => {
				const keywordId = idsByName.get(name);

				return keywordId ? [{ metadataId, keywordId }] : [];
			});
			await forEachChunked(junctionRows, (chunk) => metadataRepository.insertKeywords({ values: chunk, tx: runTx }));
		});
	}

	async createSeasonAndEpisode({
		metadataId,
		metadataStableKey,
		seasonInfo,
		episodeInfo,
		flagMissingTranslation,
		tx: parentTx,
	}: {
		metadataId: string;
		metadataStableKey?: string | null | undefined;
		seasonInfo: ProviderSeasonResult;
		episodeInfo?: ProviderEpisodeResult | undefined;
		/** Series-level fallback-language flag — written in the same transaction (no standalone contended write). */
		flagMissingTranslation?: boolean | undefined;
		tx?: DatabaseTransaction | undefined;
	}) {
		return await runInTransaction(parentTx, async (tx) => {
			const season = await seasonsRepository.findOrCreateByIdentity({
				metadataId,
				seasonNumber: Number(seasonInfo.seasonNumber),
				metadataStableKey,
				values: {
					metadataId,
					seasonNumber: Number(seasonInfo.seasonNumber),
					name: seasonInfo.name,
					overview: seasonInfo.overview,
					airDate: seasonInfo.airDate,
					status: seasonInfo.status,
				},
				tx,
			});

			if (!season) return null;

			let episode: Awaited<ReturnType<typeof episodesRepository.findOrCreateByIdentity>> | null = null;
			let episodeCreated = false;
			if (episodeInfo) {
				// A second file for an already-imported episode must not re-notify viewers.
				const existingEpisode = await episodesRepository.findIdByMetadataSeasonAndNumber(
					metadataId,
					Number(seasonInfo.seasonNumber),
					Number(episodeInfo.episodeNumber),
					"regular",
					tx,
				);
				episode = await episodesRepository.findOrCreateByIdentity({
					seasonId: season.id,
					episodeNumber: Number(episodeInfo.episodeNumber),
					seasonStableKey: season.stableKey,
					values: {
						seasonId: season.id,
						episodeNumber: Number(episodeInfo.episodeNumber),
						absoluteNumber: episodeInfo.absoluteNumber === undefined ? null : Number(episodeInfo.absoluteNumber),
						title: episodeInfo.name,
						overview: episodeInfo.overview,
						airDate: episodeInfo.airDate,
					},
					tx,
				});
				episodeCreated = existingEpisode === undefined;
			}

			if (flagMissingTranslation) await metadataRepository.flagMissingTranslation(metadataId, tx);

			return { season, ...(episode ? { episode, episodeCreated } : {}) };
		});
	}

	/** Deletes the given relation rows unless a field lock protects them. */
	private async deleteUnlockedRelations(
		metadataId: string,
		locked: ReadonlySet<string>,
		tx: DatabaseTransaction,
		relations: readonly LockedRelation[],
	): Promise<void> {
		const unlocked = relations.filter((relation) => !isRelationLocked(locked, relation));
		for (const relation of unlocked) {
			await RELATION_DELETES[relation](metadataId, tx);
		}
	}

	/** The five non-credit relation processors, each skipped when its field lock is set. */
	private async processMetadataRelations(
		metadataId: string,
		providerName: string,
		metadata: ProviderMetadataResult,
		tx: DatabaseTransaction,
		locked: ReadonlySet<string>,
	): Promise<void> {
		const runUnlessLocked = async (relation: LockedRelation, work: () => Promise<unknown>) => {
			if (isRelationLocked(locked, relation)) return;

			await work();
		};

		await runUnlessLocked("collections", () =>
			collectionRepository.process({ metadataId, providerName, collections: metadata.collection, tx }),
		);
		await runUnlessLocked("companies", () =>
			companiesRepository.process({ metadataId, providerName, items: metadata.productionCompanies, tx }),
		);
		await runUnlessLocked("genres", () => genreRepository.process({ metadataId, providerName, items: metadata.genres, tx }));
		await runUnlessLocked("keywords", () => keywordsRepository.process({ metadataId, providerName, items: metadata.keywords, tx }));
		await runUnlessLocked("ratings", async () => {
			await metadataRepository.insertRatings({ values: toRatingRows(metadataId, providerName, metadata), tx });
			await refreshRatingValue([metadataId], tx);
		});
	}

	private async createMetadataRelations(
		metadataId: string,
		providerName: string,
		metadata: ProviderMetadataResult,
		tx: DatabaseTransaction,
		options: {
			locked?: ReadonlySet<string> | undefined;
			castReset?: boolean | undefined;
			/** The caller already deleted the unlocked credit rows in this transaction. */
			creditsCleared?: boolean | undefined;
		} = {},
	) {
		const locked = options.locked ?? new Set<string>();
		const castReset = options.castReset ?? false;
		const creditsCleared = options.creditsCleared ?? false;
		const processCredits = () => {
			if (locked.has("cast") && locked.has("crew"))
				return Promise.resolve({ castChanged: false, personImages: [] as MetadataPersonImages });
			// With the stored rows already deleted and no incoming credits there is
			// nothing left to reconcile: the row sync would only re-read what this
			// transaction removed. `castReset` still repairs the derived cast order.
			const noIncomingCredits = (metadata.cast ?? []).length === 0 && (metadata.crew ?? []).length === 0;
			if (creditsCleared && noIncomingCredits) return Promise.resolve({ castChanged: false, personImages: [] as MetadataPersonImages });
			return peopleRepository.processMetadataCredits({
				metadataId,
				providerName,
				cast: metadata.cast,
				crew: metadata.crew,
				castLocked: locked.has("cast"),
				crewLocked: locked.has("crew"),
				tx,
			});
		};

		await this.processMetadataRelations(metadataId, providerName, metadata, tx, locked);

		const { castChanged, personImages } = await processCredits();
		// `castReset` covers a rematch that deleted the cast rows first: with
		// an empty incoming cast the row sync sees no change to make, yet the
		// stored order must still fall back to the no-cast sentinel.
		if (castChanged || castReset) await refreshCastOrder([metadataId], tx);

		return personImages;
	}
}

/** Scalar columns a field lock protects. An undefined column is skipped by the update, so its stored value stays. */
function toUnlockedMetadataValues(values: ReturnType<typeof toMetadataValues>, locked: ReadonlySet<string>) {
	return {
		...values,
		title: locked.has("title") ? undefined : values.title,
		originalTitle: locked.has("originalTitle") ? undefined : values.originalTitle,
		overview: locked.has("overview") ? undefined : values.overview,
		tagline: locked.has("tagline") ? undefined : values.tagline,
		releaseDate: locked.has("releaseDate") ? undefined : values.releaseDate,
		status: locked.has("status") ? undefined : values.status,
		budget: locked.has("budget") ? undefined : values.budget,
		revenue: locked.has("revenue") ? undefined : values.revenue,
	};
}

/**
 * Maps a provider result to `metadata_ratings` rows. Providers may expose many
 * ratings at once (e.g. OMDb → IMDb / Rotten Tomatoes / Metacritic); when only
 * the legacy `voteAverage`/`voteCount` pair is present a single rating is
 * synthesized under the provider's own id. Values are clamped to `[0, maxValue]`
 * to satisfy the table check constraint.
 */
function toRatingRows(metadataId: string, providerName: string, metadata: ProviderMetadataResult) {
	let ratings = metadata.ratings && metadata.ratings.length > 0 ? metadata.ratings : [];
	if (ratings.length === 0 && metadata.voteAverage !== undefined) {
		ratings = [{ source: providerName, value: metadata.voteAverage, maxValue: 10, votes: metadata.voteCount }];
	}

	return ratings
		.filter((rating) => isValidRating(rating))
		.map((rating) => {
			const maxValue = rating.maxValue && rating.maxValue > 0 ? rating.maxValue : 10;

			return {
				metadataId,
				source: rating.source.trim(),
				label: rating.label,
				value: clamp(rating.value, 0, maxValue),
				maxValue,
				votes: rating.votes && rating.votes > 0 ? Math.round(rating.votes) : 0,
				url: rating.url,
			};
		});
}

export const metadataPersistenceRepository = new MetadataPersistenceRepository();
