import { findGlobalAnalytics, findTopPlayedMedia, findTopWatchedMedia } from "./analytics.reader";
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
import { findPluginHistoryPage, findPluginHistoryTotals, findPluginTopGenres, findPluginTopMetadataIds } from "./plugin-history.reader";
import { findViewingsForTitle } from "./title-history.reader";

export const watchedHistoryRepository = {
	countAll,
	isWatched,
	findPage: findWatchedPage,
	/** Aggregated per (metadata, local day, hour) insight rows; see {@link findInsightAggregates}. */
	findInsightAggregates,
	findInsightRelations,
	findFirstWatchedAt,
	findPluginHistoryPage,
	findPluginHistoryTotals,
	findPluginTopGenres,
	findPluginTopMetadataIds,
	findTopWatchedMedia,
	findTopPlayedMedia,
	findGlobalAnalytics,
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
