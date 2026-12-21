import { systemResourcesService } from "@/config/system-resources.service";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { ContentRatingPolicyFilter } from "@/repositories/catalog/content-rating.filters";

import {
	findGlobalAnalytics,
	findTopPlayedMedia,
	findTopWatchedMedia,
	type GlobalAnalyticsOptions,
	type TopPlayedMediaOptions,
	type TopWatchedMediaOptions,
} from "./analytics.reader";
import {
	clearForProfile,
	countAll,
	deleteViewing,
	deleteViewings,
	insertAdoptedViewing,
	isWatched,
	pruneOlderThan,
	recordPlay,
	recordPlays,
	recordViewing,
} from "./history.repository";
import { findFirstWatchedAt, findInsightAggregates, findInsightRelations } from "./insights.reader";
import { findWatchedPage } from "./listing.reader";
import { findPluginHistoryPage, findPluginHistoryStats } from "./plugin-history.reader";
import { findViewingsForTitle } from "./title-history.reader";

export const watchedHistoryRepository = {
	countAll,
	isWatched,
	findPage: findWatchedPage,
	/** Aggregated per (metadata, local day, hour) insight rows; see {@link findInsightAggregates}. */
	findInsightAggregates: (profileId: string, since?: Date, until?: Date, contentRatingPolicy?: ContentRatingPolicyFilter) =>
		findInsightAggregates(databaseFactory.getClient(), profileId, since, until, contentRatingPolicy),
	findInsightRelations: (metadataIds: string[]) =>
		findInsightRelations(databaseFactory.getClient(), metadataIds, systemResourcesService.getRelationQueryConcurrency()),
	findFirstWatchedAt: (profileId: string, contentRatingPolicy?: ContentRatingPolicyFilter) =>
		findFirstWatchedAt(databaseFactory.getClient(), profileId, contentRatingPolicy),
	findPluginHistoryPage,
	findPluginHistoryStats,
	findTopWatchedMedia: (options: TopWatchedMediaOptions) => findTopWatchedMedia(databaseFactory.getClient(), options),
	findTopPlayedMedia: (options: TopPlayedMediaOptions) => findTopPlayedMedia(databaseFactory.getClient(), options),
	findGlobalAnalytics: (options: GlobalAnalyticsOptions) => findGlobalAnalytics(databaseFactory.getClient(), options),
	/** Records a play that ends now. */
	recordPlay,
	/** Records many plays that end now in one insert (bulk "mark watched"). */
	recordPlays,
	/** Records a completed viewing at an explicit time (manual entry). */
	recordViewing,
	/** Inserts an adopted viewing with its original manual flag and timestamps. */
	insertAdoptedViewing,
	/** Deletes one of the profile's own viewing rows. */
	deleteViewing,
	/** Deletes every listed viewing of one profile in one statement. */
	deleteViewings,
	/** Every viewing of one title by the profile, for a title-wide unwatch. */
	findViewingsForTitle,
	clearForProfile,
	pruneOlderThan,
};
