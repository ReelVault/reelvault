import { metric, printTable, suiteArgs, summarizeLatencies, task } from "benchkit";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { runGlobalAnalytics } from "@/repositories/users/watched-history/analytics-worker.runner";
import { findGlobalAnalytics } from "@/repositories/users/watched-history/analytics.reader";

import { seedCatalog } from "./lib/seed.utils";

/**
 * Admin analytics on a real seeded database: the inline compute against the
 * worker path (spawn + compute on the first call, warm worker afterwards).
 * The first call is the cold number; the rest show the warm worker.
 */
export const meta = { description: "Analytics worker (global dashboard compute: inline vs worker cold/warm)" };

const args = suiteArgs();
const PROFILE_ID = "profile-1";
const YEAR_MS = 365 * 24 * 3600 * 1000;

task("analytics-worker: global analytics", async () => {
	databaseFactory.migrate();
	const seedNow = seedCatalog(databaseFactory.sqlite, {
		rows: args.rows,
		profile: { id: PROFILE_ID },
		history: { profileId: PROFILE_ID, everyNth: 1, duration: 1200 },
		progress: true,
	});
	const client = databaseFactory.getClient();
	const options = { since: new Date(seedNow - YEAR_MS), minInterruptedSeconds: 30, topLimit: 10 };

	const inlineTimes: number[] = [];
	let inline: Awaited<ReturnType<typeof findGlobalAnalytics>> | undefined;
	for (let index = 0; index < 3; index++) {
		const startedAt = performance.now();
		inline = await findGlobalAnalytics(client, options);
		inlineTimes.push(performance.now() - startedAt);
	}

	const workerTimes: number[] = [];
	let worker: Awaited<ReturnType<typeof runGlobalAnalytics>> | undefined;
	for (let index = 0; index < 6; index++) {
		const startedAt = performance.now();
		worker = await runGlobalAnalytics(options);
		workerTimes.push(performance.now() - startedAt);
	}

	if (!inline || !worker) throw new Error("[analytics-worker] no analytics result");
	if (JSON.stringify(worker) !== JSON.stringify(inline))
		throw new Error("[analytics-worker] worker result differs from the inline compute");

	const inlineStats = summarizeLatencies(inlineTimes);
	const coldMs = workerTimes[0] ?? 0;
	const warmStats = summarizeLatencies(workerTimes.slice(1));
	printTable(
		"Global analytics compute",
		["path", "p50", "p95", "max"],
		[
			["inline", fmt(inlineStats.p50Ms), fmt(inlineStats.p95Ms), fmt(inlineStats.maxMs)],
			["worker cold", fmt(coldMs), "-", "-"],
			["worker warm", fmt(warmStats.p50Ms), fmt(warmStats.p95Ms), fmt(warmStats.maxMs)],
		],
	);

	return {
		ok: true,
		data: {
			metrics: {
				"analytics inline p50 ms": metric(inlineStats.p50Ms, false),
				"analytics worker cold ms": metric(coldMs, false),
				"analytics worker warm p50 ms": metric(warmStats.p50Ms, false),
				"analytics worker warm p95 ms": metric(warmStats.p95Ms, false),
				"analytics worker speedup": metric(inlineStats.p50Ms / Math.max(warmStats.p50Ms, 0.001), true),
			},
		},
	};
});

function fmt(value: number): string {
	return `${value.toFixed(1)}ms`;
}
