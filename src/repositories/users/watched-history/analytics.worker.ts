import { Database } from "bun:sqlite";

import type { InsightsRange } from "@reelvault/sdk/common";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { openReadOnlyConnection, type ReadConnectionPragmas } from "@/integrations/drizzle-orm/database-read-connection.utils";
import { relations } from "@/integrations/drizzle-orm/relations.schema";
import type { ContentRatingPolicyFilter } from "@/repositories/catalog/content-rating.filters";
import { detach } from "@/utils/async/promise.utils";

import { findGlobalAnalytics } from "./analytics.reader";
import { computeInsights, computeWrapped, type InsightsComputation, type WrappedComputation } from "./insights.aggregator";

/**
 * One cache-miss compute of the watched-history pages. The worker opens its own
 * read-only SQLite connection, so the synchronous reads and aggregation never
 * touch the server's event loop; only the small result crosses back.
 */
export type AnalyticsWorkerTask =
	| {
			kind: "globalAnalytics";
			dbPath: string;
			pragmas: ReadConnectionPragmas;
			since: number;
			minInterruptedSeconds: number;
			topLimit: number;
	  }
	| {
			kind: "insights";
			dbPath: string;
			pragmas: ReadConnectionPragmas;
			profileId: string;
			range: InsightsRange;
			now: number;
			contentRatingPolicy: ContentRatingPolicyFilter | undefined;
			concurrency: number | undefined;
	  }
	| {
			kind: "wrapped";
			dbPath: string;
			pragmas: ReadConnectionPragmas;
			profileId: string;
			year: number;
			contentRatingPolicy: ContentRatingPolicyFilter | undefined;
			concurrency: number | undefined;
	  };

/** One posted task; the id matches the reply back to its caller. */
export interface AnalyticsWorkerRequest {
	id: number;
	task: AnalyticsWorkerTask;
}

export type GlobalAnalyticsComputation = Awaited<ReturnType<typeof findGlobalAnalytics>>;

export type AnalyticsWorkerReply =
	| { ok: true; kind: "globalAnalytics"; data: GlobalAnalyticsComputation }
	| { ok: true; kind: "insights"; data: InsightsComputation }
	| { ok: true; kind: "wrapped"; data: WrappedComputation }
	| { ok: false; error: string };

export interface AnalyticsWorkerMessage {
	id: number;
	reply: AnalyticsWorkerReply;
}

/** `postMessage` with `Reflect.apply` keeps the one-argument worker signature. */
function reply(message: AnalyticsWorkerMessage): void {
	Reflect.apply(globalThis.postMessage, globalThis, [message]);
}

/** The compute for one task, against this worker's own read connection. */
async function runTask(task: AnalyticsWorkerTask, db: Database): Promise<AnalyticsWorkerReply> {
	const client = drizzle({ client: db, relations });
	if (task.kind === "globalAnalytics") {
		const data = await findGlobalAnalytics(client, {
			since: new Date(task.since),
			minInterruptedSeconds: task.minInterruptedSeconds,
			topLimit: task.topLimit,
		});

		return { ok: true, kind: "globalAnalytics", data };
	}

	const shared = { profileId: task.profileId, contentRatingPolicy: task.contentRatingPolicy, concurrency: task.concurrency };
	if (task.kind === "insights") {
		return { ok: true, kind: "insights", data: await computeInsights(client, { ...shared, range: task.range, now: new Date(task.now) }) };
	}

	return { ok: true, kind: "wrapped", data: await computeWrapped(client, { ...shared, year: task.year }) };
}

/**
 * The same synchronous SQLite reads and aggregation the request path runs, but
 * on this worker thread: the admin dashboard and the insight/wrapped caches
 * recompute on every miss, and holding the loop for that whole span froze
 * playback heartbeats with it. A read-only connection of its own keeps the
 * server's connection and write lock untouched; the runner terminates the
 * worker when it is done with it.
 */
async function handleTask({ id, task }: AnalyticsWorkerRequest): Promise<void> {
	let db: Database | undefined;
	try {
		db = openReadOnlyConnection(task.dbPath, task.pragmas);
		reply({ id, reply: await runTask(task, db) });
	} catch (error) {
		reply({ id, reply: { ok: false, error: error instanceof Error ? error.message : String(error) } });
	} finally {
		db?.close();
	}
}

globalThis.addEventListener("message", (event: MessageEvent<AnalyticsWorkerRequest>) => {
	// handleTask owns every error and always replies, so the detached promise cannot reject.
	detach(handleTask(event.data));
});
