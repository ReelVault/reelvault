import { and, asc, count, eq, gt, inArray, isNotNull, notExists, type SQL, sql } from "drizzle-orm";

import { CORE_ARTIFACTS_OWNER } from "@/integrations/drizzle-orm/constants/media-artifacts.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { MemoryCache } from "@/utils/cache/memory.cache";

/** One job-count row of a regeneration operation: a status, and the skip reason from its result when there is one. */
export interface RegenerationOutcomeRow {
	status: string;
	skipped: string | null;
	count: number;
}

interface TrickplayStats {
	total: number;
	withTrickplay: number;
	missingTrickplay: number;
}

/** What a regeneration pass covers: every file, or the files of one library, one title or one season. */
export type TrickplayRegenerationScope = { kind: "all" } | { kind: "library" | "title" | "season"; id: string };

class TrickplayRepository {
	/** The admin trickplay page polls this whole-catalog aggregate; a short cache
	 * avoids re-running the LEFT JOIN + DISTINCT count on every poll. */
	private readonly statsCache = new MemoryCache<TrickplayStats>({ ttlMs: 5_000, maxSize: 1, name: "trickplay-stats" });

	/** Drops the cached coverage counts, so the admin view reflects previews that were just removed. */
	clearStatsCache(): void {
		this.statsCache.clear();
	}

	/**
	 * Media files with a playable duration that match the scope, in id order. Without `force` the files that
	 * already have core previews are left out, so a pass only fills the gaps.
	 */
	async findMediaFileIdsForRegeneration(scope: TrickplayRegenerationScope, force: boolean, limit: number): Promise<string[]> {
		const rows = await databaseFactory
			.getClient()
			.select({ id: schema.mediaFiles.id })
			.from(schema.mediaFiles)
			.where(this.regenerationFilter(scope, force))
			.orderBy(asc(schema.mediaFiles.id))
			.limit(limit);

		return rows.map((row) => row.id);
	}

	/** How many media files {@link findMediaFileIdsForRegeneration} matches, before its cap. */
	async countForRegeneration(scope: TrickplayRegenerationScope, force: boolean): Promise<number> {
		return await databaseFactory.getClient().$count(schema.mediaFiles, this.regenerationFilter(scope, force));
	}

	/** Media files that have no core-generated trickplay artifacts yet. */
	findMediaFileIdsMissingTrickplay(limit = 2000): Promise<string[]> {
		return this.findMediaFileIdsForRegeneration({ kind: "all" }, false, limit);
	}

	/** Job counts of one operation, grouped by status and by the `skipped` reason in the JSON result. */
	async countRegenerationOutcomes(operationId: string): Promise<RegenerationOutcomeRow[]> {
		const skipped = sql<string | null>`json_extract(${schema.workerJobs.result}, '$.skipped')`;

		return await databaseFactory
			.getClient()
			.select({ status: schema.workerJobs.status, skipped, count: count() })
			.from(schema.workerJobs)
			.where(eq(schema.workerJobs.operationId, operationId))
			.groupBy(schema.workerJobs.status, skipped);
	}

	async stats(): Promise<TrickplayStats> {
		return await this.statsCache.getOrSet("all", async () => {
			const client = databaseFactory.getClient();
			const [row] = await client
				.select({
					total: count(),
					// A file can own several trickplay artifacts (multiple versions/resolutions);
					// the EXISTS probe counts each file once without the LEFT JOIN multiplying
					// rows into a DISTINCT count over every artifact.
					withTrickplay:
						sql<number>`coalesce(sum(case when exists (select 1 from ${schema.mediaArtifacts} where ${schema.mediaArtifacts.mediaFileId} = ${schema.mediaFiles.id} and ${schema.mediaArtifacts.kind} = 'trickplay' and ${schema.mediaArtifacts.pluginId} = ${CORE_ARTIFACTS_OWNER}) then 1 else 0 end), 0)`.mapWith(
							Number,
						),
				})
				.from(schema.mediaFiles)
				.where(and(isNotNull(schema.mediaFiles.duration), gt(schema.mediaFiles.duration, 0)));
			const total = row?.total ?? 0;
			const withTrickplay = row?.withTrickplay ?? 0;

			return { total, withTrickplay, missingTrickplay: total - withTrickplay };
		});
	}

	/** The WHERE clause shared by the scoped list and its count. */
	private regenerationFilter(scope: TrickplayRegenerationScope, force: boolean): SQL | undefined {
		const client = databaseFactory.getClient();
		const conditions: SQL[] = [isNotNull(schema.mediaFiles.duration), gt(schema.mediaFiles.duration, 0)];

		if (!force) {
			conditions.push(
				notExists(
					client
						.select({ one: sql`1` })
						.from(schema.mediaArtifacts)
						.where(
							and(
								eq(schema.mediaArtifacts.mediaFileId, schema.mediaFiles.id),
								eq(schema.mediaArtifacts.kind, "trickplay"),
								eq(schema.mediaArtifacts.pluginId, CORE_ARTIFACTS_OWNER),
							),
						),
				),
			);
		}

		switch (scope.kind) {
			case "library":
				conditions.push(eq(schema.mediaFiles.libraryId, scope.id));
				break;
			case "title":
				conditions.push(eq(schema.mediaFiles.metadataId, scope.id));
				break;
			case "season": {
				const seasonEpisodes = client
					.select({ id: schema.episodes.id })
					.from(schema.episodes)
					.where(eq(schema.episodes.seasonId, scope.id));
				conditions.push(inArray(schema.mediaFiles.episodeId, seasonEpisodes));
				break;
			}
			case "all":
				break;
			default:
				break;
		}

		return and(...conditions);
	}
}

export const trickplayRepository = new TrickplayRepository();
