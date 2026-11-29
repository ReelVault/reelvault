import { findGlobalAnalytics, findTopPlayedMedia, findTopWatchedMedia } from "./watched-history/analytics.reader";
import {
	clearForProfile,
	countAll,
	deleteViewing,
	isWatched,
	pruneOlderThan,
	recordPlay,
	recordPlays,
	recordViewing,
} from "./watched-history/history.repository";
import { findInsightAggregates, findInsightRelations } from "./watched-history/insights.reader";
import { findWatchedPage } from "./watched-history/listing.reader";

export const watchedHistoryRepository = {
	countAll,
	isWatched,
	findPage: findWatchedPage,
	/** Aggregated per (metadata, local day, hour) insight rows; see {@link findInsightAggregates}. */
	findInsightAggregates,
	findInsightRelations,
	findTopWatchedMedia,
	findTopPlayedMedia,
	findGlobalAnalytics,
	/** Records a play that ends now. */
	recordPlay,
	/** Records many plays that end now in one insert (bulk "mark watched"). */
	recordPlays,
	/** Records a completed viewing at an explicit time (manual entry). */
	recordViewing,
	/** Deletes one of the profile's own viewing rows. */
	deleteViewing,
	clearForProfile,
	pruneOlderThan,
};
