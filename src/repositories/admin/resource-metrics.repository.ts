import { and, desc, eq, gte, lt, sql } from "drizzle-orm";

import { DAY, HOUR } from "@/config/server/server.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { DomainError } from "@/utils/errors/domain.errors";

const metrics = schema.resourceMetrics;

type ResourceMetricRecord = typeof metrics.$inferSelect;

interface CreateResourceMetricInput {
	cpuUsedPercent: number;
	cpuLoadAvg1: number;
	cpuLoadAvg5: number;
	cpuLoadAvg15: number;
	memoryUsedMb: number;
	memoryTotalMb: number;
	memoryPercent: number;
	diskUsedGb: number;
	diskTotalGb: number;
	diskPercent: number;
	pressure: string;
	activeStreams: number;
	activeWorkers: Record<string, number>;
}

export interface ResourceHistorySample {
	id: string;
	createdAt: Date;
	cpuUsedPercent: number;
	memoryPercent: number;
	diskPercent: number;
	pressure: string;
	activeWorkers: Record<string, number>;
}

export const resourceMetricsRepository = {
	async create(input: CreateResourceMetricInput): Promise<ResourceMetricRecord> {
		const retentionUntil = new Date(Date.now() + DAY); // 24h
		const [record] = await databaseFactory
			.getClient()
			.insert(metrics)
			.values({ ...input, retentionUntil })
			.returning();
		if (!record) throw new DomainError("internal", "Failed to create resource metric", { code: "resource_metrics.create_failed" });

		return record;
	},

	async getHistory(hours = 24, maxPoints = 480): Promise<ResourceHistorySample[]> {
		const cutoff = new Date(Date.now() - hours * HOUR);
		const client = databaseFactory.getClient();
		const [countRow] = await client
			.select({ count: sql<number>`COUNT(*)`.mapWith(Number) })
			.from(metrics)
			.where(gte(metrics.createdAt, cutoff));
		// Even stride over the newest-first rows keeps the newest sample and bounds
		// the payload for charts — a 24 h window at ~30 s cadence spans thousands of
		// rows, far past what a graph can render. The stride goes into SQL so the
		// client never materializes rows it will throw away (exports pass Infinity).
		const stride = Math.max(1, Math.ceil((countRow?.count ?? 0) / maxPoints));
		// A derived table in the JOIN is evaluated once. An `IN (SELECT ... ROW_NUMBER() ...)`
		// with Drizzle's table-qualified columns is a CORRELATED list subquery in SQLite:
		// it re-runs the window per outer row (O(n²), ~35 s on a 24 h window) and matches
		// every row instead of thinning the history.
		const ranked = client
			.select({
				id: metrics.id,
				rn: sql<number>`ROW_NUMBER() OVER (ORDER BY ${metrics.createdAt} DESC)`.mapWith(Number).as("rn"),
			})
			.from(metrics)
			.where(gte(metrics.createdAt, cutoff))
			.as("ranked");

		return await client
			.select({
				id: metrics.id,
				createdAt: metrics.createdAt,
				cpuUsedPercent: metrics.cpuUsedPercent,
				memoryPercent: metrics.memoryPercent,
				diskPercent: metrics.diskPercent,
				pressure: metrics.pressure,
				activeWorkers: metrics.activeWorkers,
			})
			.from(metrics)
			.innerJoin(ranked, eq(metrics.id, ranked.id))
			.where(and(gte(metrics.createdAt, cutoff), sql`((${ranked.rn} - 1) % ${stride} = 0)`))
			.orderBy(desc(metrics.createdAt));
	},

	async getAggregates(hours = 24): Promise<{
		avgCpu: number;
		maxCpu: number;
		avgMemory: number;
		maxMemory: number;
		avgDisk: number;
		maxDisk: number;
		snapshotCount: number;
	}> {
		const cutoff = new Date(Date.now() - hours * HOUR);
		const [result] = await databaseFactory
			.getClient()
			.select({
				avgCpu: sql<number>`AVG(${metrics.cpuUsedPercent})`.mapWith(Number),
				maxCpu: sql<number>`MAX(${metrics.cpuUsedPercent})`.mapWith(Number),
				avgMemory: sql<number>`AVG(${metrics.memoryPercent})`.mapWith(Number),
				maxMemory: sql<number>`MAX(${metrics.memoryPercent})`.mapWith(Number),
				avgDisk: sql<number>`AVG(${metrics.diskPercent})`.mapWith(Number),
				maxDisk: sql<number>`MAX(${metrics.diskPercent})`.mapWith(Number),
				snapshotCount: sql<number>`COUNT(*)`.mapWith(Number),
			})
			.from(metrics)
			.where(gte(metrics.createdAt, cutoff));

		return {
			avgCpu: result?.avgCpu ?? 0,
			maxCpu: result?.maxCpu ?? 0,
			avgMemory: result?.avgMemory ?? 0,
			maxMemory: result?.maxMemory ?? 0,
			avgDisk: result?.avgDisk ?? 0,
			maxDisk: result?.maxDisk ?? 0,
			snapshotCount: result?.snapshotCount ?? 0,
		};
	},

	async cleanupOlderThan(cutoff: Date): Promise<number> {
		const result = await databaseFactory.getClient().delete(metrics).where(lt(metrics.retentionUntil, cutoff));

		return result.changes;
	},
};
