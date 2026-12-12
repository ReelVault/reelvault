import type { DiscoverQuery, DiscoverResponse, DiscoverSection, MetadataImageTypesQuery } from "@reelvault/sdk/common";
import { serverConfig } from "@/config/server/server.config";
import { DAY } from "@/config/server/server.constants";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { parseImageTypes } from "@/services/catalog/metadata/records/catalog-reads.reader";
import { ratingFilterForProfile } from "@/services/users/ratings/content-rating.service";
import { detachCatching } from "@/utils/async/promise.utils";
import { assertProfileId } from "@/utils/errors/domain.errors";
import { queryTracingEnabled, runWithQueryScope } from "@/utils/http/query-scope.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { clamp } from "@/utils/math/math.utils";
import { discoverSnapshotStore } from "./discover-snapshot.store";
import { buildDiscoverFallback, loadDiscoverGlobalData } from "./discover-view.builder";

/** Beyond this age a snapshot is too untrustworthy to serve whole rows from. */
const MAX_SNAPSHOT_AGE_MS = DAY;

/** One burst of writes enqueues one refresh, not one per invalidated profile. */
const REFRESH_ENQUEUE_COOLDOWN_MS = 10_000;

export interface DiscoverViewResult {
	view: DiscoverResponse;
	stale: boolean;
}

/** Canonical order keeps a section-only response stable regardless of query order. */
const DISCOVER_SECTIONS: readonly DiscoverSection[] = [
	"recentlyAddedMovies",
	"recentlyAddedShows",
	"recommendations",
	"recommendedMovies",
	"recommendedShows",
	"trending",
];

type DiscoverRows = NonNullable<DiscoverResponse["recommendedMovies"]>;

/** The per-request view query: the SDK section/limit/fields shape plus the `imageTypes` narrowing. */
type DiscoverViewQuery = DiscoverQuery & MetadataImageTypesQuery;

/** The default view keeps the three recommendation lists as the served-id source. */
function servedDiscoverIds(sliced: Record<DiscoverSection, DiscoverRows>, requested?: Set<DiscoverSection>) {
	const served = new Set<string>();
	const sections: readonly DiscoverSection[] = requested ? DISCOVER_SECTIONS : ["recommendations", "recommendedMovies", "recommendedShows"];
	for (const section of sections) {
		if (requested && !requested.has(section)) continue;
		for (const metadata of sliced[section]) served.add(metadata.id);
	}

	return served;
}

function buildDiscoverView(
	full: DiscoverResponse,
	sliced: Record<DiscoverSection, DiscoverRows>,
	requested: Set<DiscoverSection> | undefined,
	project: (rows: DiscoverRows) => DiscoverRows,
): DiscoverResponse {
	const rowsFor = (section: DiscoverSection, rows: DiscoverRows): DiscoverRows =>
		requested === undefined || requested.has(section) ? project(rows) : [];
	const served = servedDiscoverIds(sliced, requested);
	const view: DiscoverResponse = {
		recentlyAddedMovies: rowsFor("recentlyAddedMovies", sliced.recentlyAddedMovies),
		recentlyAddedShows: rowsFor("recentlyAddedShows", sliced.recentlyAddedShows),
		recommendations: rowsFor("recommendations", sliced.recommendations),
		recommendedMovies: rowsFor("recommendedMovies", sliced.recommendedMovies),
		recommendedShows: rowsFor("recommendedShows", sliced.recommendedShows),
		recommendationReasons: (full.recommendationReasons ?? []).filter((reason) => served.has(reason.metadataId)),
		trending: rowsFor("trending", sliced.trending),
	};
	if (requested) {
		for (const section of DISCOVER_SECTIONS) {
			if (!requested.has(section)) Reflect.deleteProperty(view, section);
		}
	}

	return view;
}

class DiscoverService {
	readonly serviceName = "DiscoverService";
	readonly logger = createLogger("DiscoverService");

	private refreshInFlight: Promise<void> | null = null;
	private lastEnqueueAt = 0;
	private enqueuerOverride: (() => Promise<void>) | undefined;

	/** Same view plus a staleness bit the route exposes as `X-Discover-Stale: 1`. */
	async getDiscoverViewWithMeta(query: DiscoverViewQuery, profileId?: string): Promise<DiscoverViewResult> {
		if (!queryTracingEnabled) return await this.buildDiscoverViewResult(query, profileId);

		return await runWithQueryScope("request", () => this.buildDiscoverViewResult(query, profileId));
	}

	private async buildDiscoverViewResult(query: DiscoverViewQuery, profileId?: string): Promise<DiscoverViewResult> {
		assertProfileId(profileId);
		const imageTypes = parseImageTypes(query.imageTypes);
		const limit = clamp(query.limit ?? 10, 1, 50);
		// awaits: sequential — the view is loaded before ratings are filtered out of it
		const { full, stale } = await this.loadFullView(profileId);

		// Ratings are filtered before slicing and field projection: a client cannot
		// ask for an excluded title by naming its fields or by widening the limit.
		const forKids = await ratingFilterForProfile<DiscoverRows[number]>(profileId, (row) => row.contentRating);
		const recommendations = forKids(full.recommendations).slice(0, limit);
		const recommendedMovies = forKids(full.recommendedMovies ?? []).slice(0, limit);
		const recommendedShows = forKids(full.recommendedShows ?? []).slice(0, limit);
		const sliced: Record<DiscoverSection, NonNullable<DiscoverResponse["recommendedMovies"]>> = {
			recentlyAddedMovies: forKids(full.recentlyAddedMovies).slice(0, limit),
			recentlyAddedShows: forKids(full.recentlyAddedShows).slice(0, limit),
			recommendations,
			recommendedMovies,
			recommendedShows,
			trending: forKids(full.trending).slice(0, limit),
		};

		const fields = parseFields({ fields: query.fields });
		// Snapshot rows carry every image kind; the per-request narrowing filters
		// the loaded rows, as the repository narrowing does for a fresh read.
		const project = (rows: DiscoverRows): DiscoverRows =>
			rows.map((row) => {
				if (!imageTypes) return applyFields(row, fields);

				const narrowed = { ...row, images: row.images.filter((image) => imageTypes.some((kind) => kind === image.imageType)) };

				return applyFields(narrowed, fields);
			});
		const requested = query.sections ? new Set<DiscoverSection>(query.sections) : undefined;
		const view = buildDiscoverView(full, sliced, requested, project);

		return { stale, view };
	}

	/** Snapshot → cheap placeholder. Full builds never run on a request path. */
	private async loadFullView(profileId: string): Promise<{ full: DiscoverResponse; stale: boolean }> {
		const snapshot = await discoverSnapshotStore.get(profileId);
		if (snapshot) {
			if (Date.now() - snapshot.generatedAt > MAX_SNAPSHOT_AGE_MS) {
				this.logger.warn("Discover snapshot is beyond the maximum age — serving the cheap fallback", { profileId });
				this.enqueueRefresh();

				return { full: this.fallbackFromView(snapshot.view), stale: true };
			}

			if (snapshot.stale) this.enqueueRefresh();

			return { full: snapshot.view, stale: snapshot.stale };
		}

		// Hard miss: a dirty placeholder plus a background build. The old 4–5 s
		// synchronous pipeline is never allowed to hold the HTTP response.
		const globals = await loadDiscoverGlobalData();
		const fallback = await buildDiscoverFallback(profileId, globals);
		await discoverSnapshotStore.put(profileId, fallback, true);
		this.enqueueRefresh();

		return { full: fallback, stale: true };
	}

	/** Zero-cost fallback from a snapshot already in memory: keep global rows, drop recommendations. */
	private fallbackFromView(view: DiscoverResponse): DiscoverResponse {
		return {
			...view,
			recommendations: [],
			recommendedMovies: [],
			recommendedShows: [],
			recommendationReasons: [],
		};
	}

	/** A profile write makes its snapshot stale without deleting it from a concurrent reader. */
	markStale(profileId: string): void {
		discoverSnapshotStore.markStale(profileId);
		this.enqueueRefresh();
	}

	/** A catalog/library write marks every profile's snapshot dirty. */
	markAllStale(): void {
		discoverSnapshotStore.clearMemory();
		discoverSnapshotStore.markAllStale();
		this.enqueueRefresh();
	}

	clearCache(profileId?: string): void {
		discoverSnapshotStore.clearMemory(profileId);
		if (profileId) return;

		this.lastEnqueueAt = 0;
	}

	/** Test seam for the background enqueue; `undefined` restores the real worker enqueue. */
	setRefreshEnqueuer(enqueuer?: () => Promise<void>): void {
		this.enqueuerOverride = enqueuer;
	}

	/** Coalesced fire-and-forget enqueue: a stale response never waits for the queue. */
	private enqueueRefresh(): void {
		const now = Date.now();
		if (
			serverConfig.discover.recommendationRefreshHours <= 0 ||
			this.refreshInFlight ||
			now - this.lastEnqueueAt < REFRESH_ENQUEUE_COOLDOWN_MS
		)
			return;
		this.lastEnqueueAt = now;

		const enqueue = async (): Promise<void> => {
			try {
				if (this.enqueuerOverride) {
					await this.enqueuerOverride();

					return;
				}

				const { enqueueDiscoverRefresh } = await import("@/workers/definitions/users/discover-recommendations-refresh.worker");
				await enqueueDiscoverRefresh();
			} finally {
				this.refreshInFlight = null;
			}
		};
		// Work enqueued from a request is background work: do not let it inherit the
		// request's async scope when a benchmark is tracing statements.
		this.refreshInFlight = queryTracingEnabled ? runWithQueryScope("background", enqueue) : enqueue();
		detachCatching(this.refreshInFlight, (error: unknown) =>
			this.logger.warn("Could not enqueue background Discover refresh", { err: error }),
		);
	}
}

export const discoverService = new DiscoverService();
