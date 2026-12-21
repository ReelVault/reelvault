import type { MetadataCandidate } from "@reelvault/sdk/common";
import type { ProviderMetadataResult } from "@reelvault/sdk/plugin";

import { systemResourcesService } from "@/config/system-resources.service";
import { sidecarSyncService } from "@/modules/metadata-sidecars/sidecar-sync.service";
import { mergeProviderMetadata, type ProviderContribution } from "@/plugins/capabilities/metadata-aggregator.service";
import type { StoredRefreshValues } from "@/repositories/catalog/metadata/refresh-values.utils";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { limitPersonImages, processPersonImages } from "@/services/catalog/metadata/providers/metadata-create.utils";
import {
	applyMetadataCandidate,
	toMetadataCandidate,
	validatedProviderMetadata,
} from "@/services/catalog/metadata/providers/metadata-normalization.mapper";
import { resolveMetadataRefreshPolicy } from "@/services/policies/library-policy.service";
import { hasEntry } from "@/utils/array/array.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { assertFound, errorMessage } from "@/utils/errors/domain.errors";
import type { CatalogImageType } from "@/utils/images/image-storage.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { isNotNullish } from "@/utils/types/type.utils";
import type { ImageProcessingData } from "@/workers/definitions/images/image-processing.worker";

import { metadataRefreshCoordinator } from "./metadata-refresh.coordinator";
import type { SeasonImageTask } from "./season-sync.utils";

export interface RefreshableMetadata {
	id: string;
	type: "movie" | "tv_show";
	providers: ReadonlyArray<{ name: string; externalId: string }>;
	primaryProviderId?: string | null | undefined;
	/** Stored refresh columns loaded with the title; the refresh diffs provider values against them. Absent when a caller did not load them. */
	title?: string | null | undefined;
	originalTitle?: string | null | undefined;
	overview?: string | null | undefined;
	tagline?: string | null | undefined;
	releaseDate?: string | null | undefined;
	status?: string | null | undefined;
	budget?: number | null | undefined;
	revenue?: number | null | undefined;
	popularity?: number | null | undefined;
	hasMissingTranslation?: boolean | null | undefined;
}

export type RefreshedMetadataValues = Pick<
	ProviderMetadataResult,
	| "title"
	| "originalTitle"
	| "overview"
	| "tagline"
	| "releaseDate"
	| "status"
	| "budget"
	| "revenue"
	| "popularity"
	| "hasMissingTranslation"
>;

/** Automatic callers (scan, scheduled sweep, bulk admin action) opt in to the library policy gate. */
export type MetadataRefreshTrigger = "explicit" | "scan" | "scheduled" | "bulk";

export interface MetadataRefreshDependencies {
	findMetadata(metadataId: string): Promise<RefreshableMetadata | undefined>;
	/** One bounded lookup per refresh; a title without media files keeps the default policy. */
	findMediaFilePath?(metadataId: string): Promise<string | undefined>;
	getLockedFields?(metadataId: string): Promise<string[]>;
	/** Resolved once per refresh and passed to every provider fetch and the season sync; absent means no language is passed. */
	resolveLanguage?(metadataId: string): Promise<string | undefined>;
	fetchProviderDetails(
		providerId: string,
		type: RefreshableMetadata["type"],
		externalId: string,
		metadataId: string,
		language?: string,
	): Promise<ProviderMetadataResult | undefined>;
	transformMetadata(candidate: MetadataCandidate): Promise<MetadataCandidate>;
	/** Whether any beforeMetadataSave handler is registered. Present and false skips the candidate build and apply, keeping only the provider-value validation; absent always runs the transform. */
	hasMetadataSaveHandlers?(): boolean;
	updateMetadata(metadataId: string, values: Partial<RefreshedMetadataValues>, storedSnapshot?: StoredRefreshValues): Promise<unknown>;
	syncCredits?(
		metadataId: string,
		providerName: string,
		metadata: ProviderMetadataResult,
		lockedFields?: readonly string[],
	): Promise<Array<{ personId: string; url: string }>>;
	syncSeasonsAndEpisodes?(
		metadataId: string,
		providerName: string,
		metadata: ProviderMetadataResult,
		providers: ReadonlyArray<{ name: string; externalId: string }>,
		language?: string,
	): Promise<SeasonImageTask[]>;
	syncMetadataRelations?(
		metadataId: string,
		providerName: string,
		metadata: ProviderMetadataResult,
		lockedFields?: readonly string[],
	): Promise<void>;
	publishRefreshed(metadataId: string, correlationId?: string): void;
	enqueueImages?: (data: ImageProcessingData, options?: { operationId?: string | undefined }) => Promise<unknown>;
	/** Batched image enqueue for one refresh (person and season/episode tasks); absent means those images go one by one through `enqueueImages`. */
	enqueueManyImages?: (entries: ImageProcessingData[], options?: { operationId?: string | undefined }) => Promise<unknown>;
}

interface RefreshImageScope {
	existing: RefreshableMetadata;
	providerId: string;
	metadata: ProviderMetadataResult;
	lockedFields: string[];
	lockedSet: Set<string>;
	operationId: string | undefined;
	resolveLanguageOnce: () => Promise<string | undefined>;
}

interface MetadataRefreshOptions {
	correlationId?: string | undefined;
	operationId?: string | undefined;
	signal?: AbortSignal | undefined;
	/** Already-fetched provider results, keyed by provider id — avoids a second network round-trip after linking a provider. */
	prefetchedProviders?: Readonly<Record<string, ProviderMetadataResult>> | undefined;
	/** Set by scan/scheduled/bulk callers. An omitted trigger is an explicit single-title refresh. */
	trigger?: MetadataRefreshTrigger | undefined;
}

/** Refreshes persisted provider metadata without performing a new title search. */
export class MetadataRefreshService {
	readonly serviceName = "MetadataRefreshService";
	readonly logger = createLogger("MetadataRefreshService");

	private readonly dependencies: MetadataRefreshDependencies;

	constructor(dependencies: MetadataRefreshDependencies) {
		this.dependencies = dependencies;
	}

	async refresh(metadataId: string, options: MetadataRefreshOptions = {}): Promise<{ metadataId: string; providerId: string }> {
		return await metadataRefreshCoordinator.request(metadataId, "all", () => this.runRefresh(metadataId, options), "refresh");
	}

	private async runRefresh(metadataId: string, options: MetadataRefreshOptions): Promise<{ metadataId: string; providerId: string }> {
		return await runSafely(
			this,
			"refresh",
			async () => {
				options.signal?.throwIfAborted();
				const existing = await this.dependencies.findMetadata(metadataId);
				assertFound(existing, "Metadata", metadataId);

				// An explicit single-id refresh (omitted or "explicit" trigger) deliberately
				// bypasses the gate: even in a `never` library an admin can still refresh
				// that one title. Only automatic callers pass a scan/scheduled/bulk trigger,
				// and `never`/`manual` skip them without touching providers, persisted
				// metadata, sidecars or events.
				if (isAutomaticRefresh(options.trigger) && !(await this.isRefreshAllowed(existing.id))) {
					this.logger.info("Skipping automatic metadata refresh — library policy disallows it", {
						metadataId: existing.id,
						trigger: options.trigger,
					});

					return { metadataId: existing.id, providerId: existing.primaryProviderId ?? "" };
				}

				const lockedFields = (await this.dependencies.getLockedFields?.(metadataId)) ?? [];
				const lockedSet = new Set(lockedFields);

				options.signal?.throwIfAborted();
				// One language resolution for the whole refresh, taken lazily: a fully
				// prefetched refresh never resolves, and prefetched providers never use it.
				let languagePromise: Promise<string | undefined> | undefined;
				const resolveLanguageOnce = async (): Promise<string | undefined> => {
					languagePromise ??= this.dependencies.resolveLanguage?.(metadataId);
					if (!languagePromise) return undefined;

					return await languagePromise;
				};
				const source = await this.fetchFromLinkedProviders(existing, options.prefetchedProviders, resolveLanguageOnce);
				if (!source) {
					return { metadataId: existing.id, providerId: existing.primaryProviderId ?? "" };
				}

				let metadata: ProviderMetadataResult;
				if (this.dependencies.hasMetadataSaveHandlers?.() === false) {
					metadata = validatedProviderMetadata(source.metadata);
				} else {
					const candidate = await this.dependencies.transformMetadata(
						toMetadataCandidate(existing.type, source.providerId, source.metadata),
					);
					metadata = applyMetadataCandidate(existing.type, source.providerId, source.metadata, candidate);
				}

				options.signal?.throwIfAborted();
				const refreshedValues = toRefreshedMetadataValues(metadata, lockedSet);
				if (hasEntry(refreshedValues)) {
					await this.dependencies.updateMetadata(existing.id, refreshedValues, storedRefreshValuesOf(existing));
				}

				if (this.dependencies.syncMetadataRelations) {
					options.signal?.throwIfAborted();
					await this.dependencies.syncMetadataRelations(existing.id, source.providerId, metadata, lockedFields);
				}

				if (this.dependencies.enqueueImages) {
					options.signal?.throwIfAborted();
					await this.enqueueRefreshImages(this.dependencies.enqueueImages, {
						existing,
						providerId: source.providerId,
						metadata,
						lockedFields,
						lockedSet,
						operationId: options.operationId ?? options.correlationId,
						resolveLanguageOnce,
					});
				}

				this.dependencies.publishRefreshed(existing.id, options.correlationId);
				// Refresh changed title/season/episode data — rewrite sidecar docs.
				sidecarSyncService.scheduleSync(existing.id);

				return { metadataId: existing.id, providerId: source.providerId };
			},
			{ logContext: { metadataId, correlationId: options.correlationId, operationId: options.operationId } },
		);
	}

	/** One path lookup and one policy resolution for the whole refresh. */
	private async isRefreshAllowed(metadataId: string): Promise<boolean> {
		const filePath = await (this.dependencies.findMediaFilePath?.(metadataId) ?? findMediaFilePath(metadataId));
		if (!filePath) return true;

		return (await resolveMetadataRefreshPolicy(filePath)) === "auto";
	}

	/** Queues poster, backdrop, logo, person and season/episode artwork for a refreshed title. */
	private async enqueueRefreshImages(
		enqueueImages: NonNullable<MetadataRefreshDependencies["enqueueImages"]>,
		scope: RefreshImageScope,
	): Promise<void> {
		const { existing, providerId, metadata, lockedFields, lockedSet, operationId } = scope;
		const urls: Array<{ type: CatalogImageType; url?: string }> = [];
		const isImagesLocked = lockedSet.has("images");
		const isPostersLocked = isImagesLocked || lockedSet.has("posters") || lockedSet.has("poster");
		const isBackdropsLocked = isImagesLocked || lockedSet.has("backdrops") || lockedSet.has("backdrop");

		if (!isPostersLocked && metadata.posterPath) urls.push({ type: "poster", url: metadata.posterPath });

		if (!isBackdropsLocked && metadata.backdropPath) urls.push({ type: "backdrop", url: metadata.backdropPath });

		if (metadata.logoPath) urls.push({ type: "logo", url: metadata.logoPath });

		if (urls.length > 0) {
			await enqueueImages({ kind: "metadata", metadataId: existing.id, urls }, { operationId });
		}

		if (this.dependencies.syncCredits) {
			const personImages = await this.dependencies.syncCredits(existing.id, providerId, metadata, lockedFields);
			const enqueueManyImages = this.dependencies.enqueueManyImages;
			if (enqueueManyImages) {
				const limited = limitPersonImages(personImages);
				if (limited.length > 0) {
					const entries: ImageProcessingData[] = limited.map(({ personId, url }) => ({ kind: "person", personId, urls: url }));
					await enqueueManyImages(entries, { operationId });
				}
			} else {
				await processPersonImages(personImages, ({ personId, url }) =>
					enqueueImages({ kind: "person", personId, urls: url }, { operationId }),
				);
			}
		}

		if (existing.type === "tv_show" && this.dependencies.syncSeasonsAndEpisodes) {
			await this.enqueueSeasonAndEpisodeImages(enqueueImages, scope);
		}
	}

	private async enqueueSeasonAndEpisodeImages(
		enqueueImages: NonNullable<MetadataRefreshDependencies["enqueueImages"]>,
		scope: RefreshImageScope,
	): Promise<void> {
		const { existing, providerId, metadata, operationId, resolveLanguageOnce } = scope;
		if (!this.dependencies.syncSeasonsAndEpisodes) return;

		const language = await resolveLanguageOnce();
		const tvTasks = await this.dependencies.syncSeasonsAndEpisodes(existing.id, providerId, metadata, existing.providers, language);
		const enqueueManyImages = this.dependencies.enqueueManyImages;
		if (enqueueManyImages) {
			if (tvTasks.length > 0) {
				await enqueueManyImages(
					tvTasks.map((task) => toWorkerImageData(task)),
					{ operationId },
				);
			}
		} else {
			await mapConcurrent(tvTasks, systemResourcesService.getIoConcurrency(), (task) =>
				enqueueImages(toWorkerImageData(task), { operationId }),
			);
		}
	}

	private async fetchFromLinkedProviders(
		metadata: RefreshableMetadata,
		prefetchedProviders: Readonly<Record<string, ProviderMetadataResult>> | undefined,
		resolveLanguageOnce: () => Promise<string | undefined>,
	): Promise<{ providerId: string; metadata: ProviderMetadataResult } | null> {
		const providers = metadata.providers.toSorted((left, right) => {
			if (left.name === metadata.primaryProviderId) return -1;

			if (right.name === metadata.primaryProviderId) return 1;

			return left.name.localeCompare(right.name) || left.externalId.localeCompare(right.externalId);
		});

		// Bounded by the title's provider-link count. If this ever needs a cap, derive it
		// from systemResourcesService rather than adding a setting (AGENTS).
		const results = await Promise.all(
			providers.map(async (provider): Promise<ProviderContribution | null> => {
				try {
					const prefetched = prefetchedProviders?.[provider.name];
					let result: ProviderMetadataResult | undefined;
					if (prefetched && prefetched.externalId === provider.externalId) {
						result = prefetched;
					} else {
						const language = await resolveLanguageOnce();
						result = await this.dependencies.fetchProviderDetails(provider.name, metadata.type, provider.externalId, metadata.id, language);
					}
					if (!result) return null;

					if (result.externalId !== provider.externalId) {
						this.logger.warn("Metadata provider returned a mismatched external ID", {
							metadataId: metadata.id,
							providerId: provider.name,
							expectedExternalId: provider.externalId,
							receivedExternalId: result.externalId,
						});

						return null;
					}

					return { providerId: provider.name, externalId: result.externalId, metadata: result };
				} catch (error) {
					this.logger.warn("Metadata provider refresh failed", {
						metadataId: metadata.id,
						providerId: provider.name,
						error: errorMessage(error),
					});

					return null;
				}
			}),
		);

		const contributions = results.filter((item) => isNotNullish(item));
		if (contributions.length === 0) {
			// Every provider failing (outage, rate limit) is an expected anomaly for
			// idempotent background refresh — keep current metadata and let the next
			// scheduled refresh try again instead of failing the job.
			this.logger.warn("No provider returned refresh data — keeping current metadata", { metadataId: metadata.id });

			return null;
		}

		const aggregated = mergeProviderMetadata(contributions);

		return { providerId: aggregated.primaryProviderId, metadata: aggregated.metadata };
	}
}

function isAutomaticRefresh(trigger: MetadataRefreshTrigger | undefined): boolean {
	return trigger === "scan" || trigger === "scheduled" || trigger === "bulk";
}

/** The stored columns of the loaded title, for the update's unchanged fast path. Missing columns read as undefined and never match a provider value. */
function storedRefreshValuesOf(existing: RefreshableMetadata): StoredRefreshValues {
	return {
		title: existing.title,
		originalTitle: existing.originalTitle,
		overview: existing.overview,
		tagline: existing.tagline,
		releaseDate: existing.releaseDate,
		status: existing.status,
		budget: existing.budget,
		revenue: existing.revenue,
		popularity: existing.popularity,
		hasMissingTranslation: existing.hasMissingTranslation,
	};
}

/** The first file of a title locates its library path; an empty title keeps the default policy. */
async function findMediaFilePath(metadataId: string): Promise<string | undefined> {
	return await mediaRepository.findFirstFilePathByMetadataId(metadataId);
}

function toRefreshedMetadataValues(metadata: ProviderMetadataResult, lockedSet: Set<string>): Partial<RefreshedMetadataValues> {
	const values: Partial<RefreshedMetadataValues> = {};
	if (!lockedSet.has("title")) values.title = metadata.title;

	if (!lockedSet.has("originalTitle")) values.originalTitle = metadata.originalTitle;

	if (!lockedSet.has("overview")) values.overview = metadata.overview;

	if (!lockedSet.has("tagline")) values.tagline = metadata.tagline;

	if (!lockedSet.has("releaseDate")) values.releaseDate = metadata.releaseDate;

	if (!lockedSet.has("status")) values.status = metadata.status;

	if (!lockedSet.has("budget")) values.budget = metadata.budget;

	if (!lockedSet.has("revenue")) values.revenue = metadata.revenue;

	values.popularity = metadata.popularity;
	// Re-evaluated on every refresh so a fixed/changed provider translation
	// state clears (or sets) the flag — not just on create/rematch. A provider
	// that omits the field entirely must not clear an existing flag (the admin
	// translation filter would silently lose the title).
	if (metadata.hasMissingTranslation !== undefined) values.hasMissingTranslation = metadata.hasMissingTranslation;

	return values;
}

/** The worker payload of a sync task: its owner row only serves the in-process image step. */
function toWorkerImageData(task: SeasonImageTask): ImageProcessingData {
	if (task.kind === "season") {
		return { kind: task.kind, metadataId: task.metadataId, seasonId: task.seasonId, seasonNumber: task.seasonNumber, urls: task.urls };
	}

	return {
		kind: task.kind,
		metadataId: task.metadataId,
		episodeId: task.episodeId,
		seasonNumber: task.seasonNumber,
		episodeNumber: task.episodeNumber,
		urls: task.urls,
	};
}
