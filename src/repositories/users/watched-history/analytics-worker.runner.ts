import type { InsightsRange } from "@reelvault/sdk/common";

import { systemResourcesService } from "@/config/system-resources.service";
import { readConnectionPragmas } from "@/integrations/drizzle-orm/database-read-connection.utils";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { ContentRatingPolicyFilter } from "@/repositories/catalog/content-rating.filters";
import { withTimeout } from "@/utils/async/promise.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { findGlobalAnalytics } from "./analytics.reader";
import type {
	AnalyticsWorkerMessage,
	AnalyticsWorkerReply,
	AnalyticsWorkerRequest,
	AnalyticsWorkerTask,
	GlobalAnalyticsComputation,
} from "./analytics.worker";
import { computeInsights, computeWrapped, type InsightsComputation, type WrappedComputation } from "./insights.aggregator";

const logger = createLogger("WatchedHistoryAnalytics");
/** Generous ceiling: the same compute runs inline without a bound, and a slow host only stretches it. */
const ANALYTICS_WORKER_TIMEOUT_MS = 60_000;
/**
 * An idle worker is terminated after this long, like the discover read worker.
 * Measured: the idle worker retains ~51 MiB RSS, while a cold spawn plus module
 * graph costs ~75 ms on the next compute (a cached admin page, so rare).
 */
const ANALYTICS_WORKER_IDLE_TIMEOUT_MS = 120_000;

/** The slice of `Worker` the compute drives. */
export interface AnalyticsWorker {
	postMessage(message: AnalyticsWorkerRequest): void;
	terminate(): void;
	unref?(): void;
	addEventListener(type: "message", listener: (event: MessageEvent<AnalyticsWorkerMessage>) => void): void;
	addEventListener(type: "error", listener: (event: ErrorEvent) => void): void;
}

export interface AnalyticsWorkerOptions {
	/** Test seam: the database file the worker reads, when the caller's data does not live at the server's path. */
	databasePath?: string | undefined;
	timeoutMs?: number | undefined;
	/** Test seam: the worker factory, so a test can count spawns; the default spawns the real analytics worker. */
	createWorker?: (() => AnalyticsWorker) | undefined;
	/** Test seam: the idle deadline of the shared worker. */
	idleTimeoutMs?: number | undefined;
}

interface PendingTask {
	resolve: (reply: AnalyticsWorkerReply) => void;
	reject: (error: Error) => void;
}

/**
 * One worker for the process, reused across cache misses: a fresh worker pays
 * its whole module graph (~60 ms) on every compute, which would make a 100 ms
 * compute three times slower than inline. Tasks run one at a time, so a reply
 * always belongs to the task in flight. The worker is terminated once it idles.
 */
interface WorkerSession {
	worker: AnalyticsWorker;
	pending: Map<number, PendingTask>;
	nextTaskId: number;
	tail: Promise<void>;
	/** Tasks waiting or in flight; the idle timer only runs while it is zero. */
	queued: number;
	idleTimer: ReturnType<typeof setTimeout> | null;
}

let session: WorkerSession | undefined;

function createAnalyticsWorker(): AnalyticsWorker {
	return new Worker(new URL("./analytics.worker.ts", import.meta.url).href, { name: "watched-history-analytics" });
}

/**
 * The live database file the worker reads, resolved from the same client the
 * inline fallback uses: a read-only second connection of the server's own
 * database (and of the test database under the test harness).
 */
export function analyticsDatabasePath(): string {
	return databaseFactory.getClient().$client.filename;
}

/** Drops a failed session: every queued task rejects and the next call starts a fresh worker. */
function failSession(failed: WorkerSession, error: Error): void {
	if (session !== failed) return;

	session = undefined;
	clearIdleTimer(failed);
	failed.worker.terminate();
	for (const pending of failed.pending.values()) pending.reject(error);
	failed.pending.clear();
}

function clearIdleTimer(current: WorkerSession): void {
	if (!current.idleTimer) return;

	clearTimeout(current.idleTimer);
	current.idleTimer = null;
}

/** Retires the shared worker once no task is queued, so a rare compute does not retain it for the process life. */
function scheduleIdleTermination(current: WorkerSession, idleTimeoutMs: number): void {
	if (session !== current || current.queued > 0) return;

	clearIdleTimer(current);
	current.idleTimer = setTimeout(() => {
		current.idleTimer = null;
		if (session !== current || current.queued > 0) return;

		session = undefined;
		current.worker.terminate();
	}, idleTimeoutMs);
	current.idleTimer.unref();
}

function getSession(options: AnalyticsWorkerOptions): WorkerSession {
	if (session) return session;

	const worker = (options.createWorker ?? createAnalyticsWorker)();
	// The worker must never hold the process open; an unfinished compute dies with the server.
	worker.unref?.();
	const created: WorkerSession = { worker, pending: new Map(), nextTaskId: 1, tail: Promise.resolve(), queued: 0, idleTimer: null };
	worker.addEventListener("message", (event) => {
		const pending = created.pending.get(event.data.id);
		if (!pending) return;
		created.pending.delete(event.data.id);
		pending.resolve(event.data.reply);
	});
	worker.addEventListener("error", (event) => failSession(created, new Error(event.message || "Watched-history analytics worker failed")));
	session = created;

	return created;
}

/** Posts one task to the shared worker, after every earlier task settled, and waits for its reply. */
async function runTask(task: AnalyticsWorkerTask, options: AnalyticsWorkerOptions): Promise<AnalyticsWorkerReply> {
	const current = getSession(options);
	// Queued before the timer could fire: a task that is waiting keeps the worker.
	clearIdleTimer(current);
	current.queued += 1;
	const id = current.nextTaskId++;
	const previous = current.tail;
	const turn = Promise.withResolvers<void>();
	current.tail = turn.promise;

	// await previous: one compute at a time, so a reply always belongs to the task in flight
	await previous;
	try {
		// A session that failed while this task was queued must reject now, not wait out the timeout.
		if (session !== current) throw new Error("Watched-history analytics worker was terminated");

		const execution = new Promise<AnalyticsWorkerReply>((resolve, reject) => {
			current.pending.set(id, { resolve, reject });
			try {
				const post = current.worker.postMessage.bind(current.worker);
				post({ id, task });
			} catch (error) {
				current.pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});

		return await withTimeout(execution, options.timeoutMs ?? ANALYTICS_WORKER_TIMEOUT_MS, "Watched-history analytics worker");
	} catch (error) {
		// A timed-out task may still occupy the worker; drop it instead of queueing behind it.
		failSession(current, error instanceof Error ? error : new Error(String(error)));
		throw error;
	} finally {
		turn.resolve();
		current.queued -= 1;
		scheduleIdleTermination(current, options.idleTimeoutMs ?? ANALYTICS_WORKER_IDLE_TIMEOUT_MS);
	}
}

/**
 * The inline compute after a worker failure: the exact code the worker runs,
 * so a broken worker costs latency, never the page.
 */
async function inlineFallback<T>(error: unknown, compute: () => Promise<T>): Promise<T> {
	logger.warn("Watched-history analytics worker failed; falling back to the inline compute", { err: error });

	return await compute();
}

/**
 * Runs the admin analytics compute in the worker; a worker that cannot start or
 * fails falls back to the inline compute, which is exactly the code the worker
 * runs, so a broken worker costs latency, never the page.
 */
export async function runGlobalAnalytics(
	options: { since: Date; minInterruptedSeconds: number; topLimit?: number },
	workerOptions: AnalyticsWorkerOptions = {},
): Promise<GlobalAnalyticsComputation> {
	const topLimit = options.topLimit ?? 10;
	try {
		const reply = await runTask(
			{
				kind: "globalAnalytics",
				dbPath: workerOptions.databasePath ?? analyticsDatabasePath(),
				pragmas: readConnectionPragmas(databaseFactory.sqlite),
				since: options.since.getTime(),
				minInterruptedSeconds: options.minInterruptedSeconds,
				topLimit,
			},
			workerOptions,
		);
		if (!reply.ok) throw new Error(reply.error);
		if (reply.kind !== "globalAnalytics") throw new Error(`Unexpected analytics worker reply: ${reply.kind}`);

		return reply.data;
	} catch (error) {
		return await inlineFallback(error, () =>
			findGlobalAnalytics(databaseFactory.getClient(), {
				since: options.since,
				minInterruptedSeconds: options.minInterruptedSeconds,
				topLimit,
			}),
		);
	}
}

/** Runs the insight-page compute in the worker, with the same inline fallback as {@link runGlobalAnalytics}. */
export async function runInsights(
	options: { profileId: string; range: InsightsRange; now: Date; contentRatingPolicy: ContentRatingPolicyFilter | undefined },
	workerOptions: AnalyticsWorkerOptions = {},
): Promise<InsightsComputation> {
	try {
		const reply = await runTask(
			{
				kind: "insights",
				dbPath: workerOptions.databasePath ?? analyticsDatabasePath(),
				pragmas: readConnectionPragmas(databaseFactory.sqlite),
				profileId: options.profileId,
				range: options.range,
				now: options.now.getTime(),
				contentRatingPolicy: options.contentRatingPolicy,
				concurrency: systemResourcesService.getRelationQueryConcurrency(),
			},
			workerOptions,
		);
		if (!reply.ok) throw new Error(reply.error);
		if (reply.kind !== "insights") throw new Error(`Unexpected analytics worker reply: ${reply.kind}`);

		return reply.data;
	} catch (error) {
		return await inlineFallback(error, () =>
			computeInsights(databaseFactory.getClient(), {
				...options,
				concurrency: systemResourcesService.getRelationQueryConcurrency(),
			}),
		);
	}
}

/** Runs the wrapped-page compute in the worker, with the same inline fallback as {@link runGlobalAnalytics}. */
export async function runWrapped(
	options: { profileId: string; year: number; contentRatingPolicy: ContentRatingPolicyFilter | undefined },
	workerOptions: AnalyticsWorkerOptions = {},
): Promise<WrappedComputation> {
	try {
		const reply = await runTask(
			{
				kind: "wrapped",
				dbPath: workerOptions.databasePath ?? analyticsDatabasePath(),
				pragmas: readConnectionPragmas(databaseFactory.sqlite),
				profileId: options.profileId,
				year: options.year,
				contentRatingPolicy: options.contentRatingPolicy,
				concurrency: systemResourcesService.getRelationQueryConcurrency(),
			},
			workerOptions,
		);
		if (!reply.ok) throw new Error(reply.error);
		if (reply.kind !== "wrapped") throw new Error(`Unexpected analytics worker reply: ${reply.kind}`);

		return reply.data;
	} catch (error) {
		return await inlineFallback(error, () =>
			computeWrapped(databaseFactory.getClient(), {
				profileId: options.profileId,
				year: options.year,
				contentRatingPolicy: options.contentRatingPolicy,
				concurrency: systemResourcesService.getRelationQueryConcurrency(),
			}),
		);
	}
}
