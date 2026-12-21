import type { AdminAuditQuery as AdminAuditQueryContract } from "@reelvault/sdk/common";
import { asc, count, desc, eq, gte, isNotNull, like, lte, max, type SQL, sql } from "drizzle-orm";

import { type DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { anyOf, filterEquals, filterInArray, filterLike, parseIdList } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { buildWhereConditions, type QueryMap } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { applySorting } from "@/integrations/drizzle-orm/query/parsing/sorting.parser";
import { pruneBefore } from "@/integrations/drizzle-orm/query/table-access/prune.utils";
import { findOffsetPage } from "@/integrations/drizzle-orm/query/table-access/reads.reader";
import { parseDateBound } from "@/utils/time/time.utils";

const sensitiveKeyRegex = /(password|pin|token|secret|refresh.?token|access.?token|id.?token)/i;

export type AdminAuditAction = "create" | "update" | "delete";

/** One audited change: what happened, and to what. */
export interface AdminAuditChange {
	action: AdminAuditAction;
	resourceType: string;
	resourceId?: string | null | undefined;
	resourceName?: string | null | undefined;
	summary?: string | null | undefined;
	before?: unknown;
	after?: unknown;
}

/**
 * One audit entry as the log stores it. The caller context is already resolved
 * into its columns, so the data layer never sees a request header.
 */
export interface AdminAuditInsert extends AdminAuditChange {
	actorUserId?: string | undefined;
	actorEmail?: string | undefined;
	actorName?: string | undefined;
	requestId?: string | undefined;
	ipAddress?: string | undefined;
	userAgent?: string | undefined;
}

/** The SDK list contract plus the two legacy filters kept on this route. */
export interface AdminAuditQuery extends AdminAuditQueryContract {
	ipAddress?: string | undefined;
	requestId?: string | undefined;
}

/** The audit filters without paging: what the list and the summary have in common. */
export type AdminAuditFilters = Omit<AdminAuditQuery, "page" | "limit">;

export type AdminAuditFilterKeys = Pick<
	AdminAuditFilters,
	"action" | "resourceType" | "actorUserId" | "ipAddress" | "requestId" | "q" | "from" | "to"
>;
export interface AdminAuditSorting {
	sortBy: NonNullable<AdminAuditQuery["sortBy"]>;
	sortOrder: "asc" | "desc";
}

const AUDIT_SORT_DEFAULTS = { sortBy: "createdAt", sortOrder: "desc" } as const;

/** One SQL handler per declared filter; the page and its COUNT share this map. */
export const adminAuditQueryMap: QueryMap<AdminAuditFilterKeys, AdminAuditSorting> = {
	filters: {
		action: (value) => filterEquals(schema.adminAuditLogs.action, value),
		resourceType: (value) => filterEquals(schema.adminAuditLogs.resourceType, value),
		actorUserId: (value) => filterInArray(schema.adminAuditLogs.actorUserId, parseIdList(value)),
		ipAddress: (value) => filterEquals(schema.adminAuditLogs.ipAddress, value),
		requestId: (value) => filterEquals(schema.adminAuditLogs.requestId, value),
		q: (value) => {
			const term = value.trim();
			if (!term) return sql`1 = 0`;

			return anyOf(filterLike(schema.adminAuditLogs.resourceId, term), filterLike(schema.adminAuditLogs.summary, term));
		},
		from: (value) => gte(schema.adminAuditLogs.createdAt, parseDateBound(value, "from")),
		to: (value) => lte(schema.adminAuditLogs.createdAt, parseDateBound(value, "to")),
	},
	orderBy: {
		createdAt: schema.adminAuditLogs.createdAt,
	},
	defaults: AUDIT_SORT_DEFAULTS,
};

export class AdminAuditRepository {
	readonly table = schema.adminAuditLogs;
	private readonly database: Pick<DatabaseFactory, "getClient">;

	constructor(database: Pick<DatabaseFactory, "getClient"> = databaseFactory) {
		this.database = database;
	}

	async insert(record: AdminAuditInsert, tx?: DatabaseTransaction): Promise<void> {
		await this.database
			.getClient({ tx })
			.insert(this.table)
			.values({
				actorUserId: record.actorUserId ?? null,
				actorEmail: record.actorEmail ?? null,
				actorName: record.actorName ?? null,
				action: record.action,
				resourceType: record.resourceType,
				resourceId: record.resourceId ?? null,
				resourceName: record.resourceName ?? null,
				summary: record.summary ?? null,
				beforeJson: serializeAuditValue(record.before),
				afterJson: serializeAuditValue(record.after),
				requestId: record.requestId ?? null,
				ipAddress: record.ipAddress ?? null,
				userAgent: record.userAgent ?? null,
			});
	}

	/** The filters that narrow the list and the per-administrator summary alike. */
	private conditionFor(filters: AdminAuditFilters): SQL | undefined {
		return buildWhereConditions(filters, adminAuditQueryMap.filters);
	}

	async findMany({ page, limit, ...query }: AdminAuditQuery & { page: number; limit: number }) {
		const condition = this.conditionFor(query);
		const sortBy = query.sortBy ?? AUDIT_SORT_DEFAULTS.sortBy;
		const sortOrder = query.sortOrder ?? AUDIT_SORT_DEFAULTS.sortOrder;

		return await findOffsetPage({
			access: { tableName: "admin_audit_logs", primaryKeyColumn: this.table.id },
			where: condition,
			orderBy: applySorting(adminAuditQueryMap.orderBy[sortBy], sortOrder),
			limit,
			offset: (page - 1) * limit,
			tiebreakerOrder: sortOrder,
			countKey: query,
			findMany: async (params) =>
				await this.database
					.getClient()
					.select()
					.from(this.table)
					.where(params.where)
					.orderBy(params.orderBy)
					.limit(params.limit)
					.offset(params.offset),
			count: () => this.database.getClient().$count(this.table, condition),
		});
	}

	/**
	 * Activity per administrator for the filters: totals per action and the latest entry, busiest
	 * first. Entries without an actor group under a null actor.
	 */
	async summarizeByActor(filters: AdminAuditFilters, limit: number) {
		const condition = this.conditionFor(filters);
		const client = this.database.getClient();
		const [total, actors] = await Promise.all([
			client.$count(this.table, condition),
			client
				.select({
					actorUserId: this.table.actorUserId,
					name: schema.users.name,
					actorName: this.table.actorName,
					total: count(),
					creates: sql<number>`coalesce(sum(case when ${this.table.action} = 'create' then 1 else 0 end), 0)`.mapWith(Number),
					updates: sql<number>`coalesce(sum(case when ${this.table.action} = 'update' then 1 else 0 end), 0)`.mapWith(Number),
					deletes: sql<number>`coalesce(sum(case when ${this.table.action} = 'delete' then 1 else 0 end), 0)`.mapWith(Number),
					lastAt: max(this.table.createdAt),
				})
				.from(this.table)
				.leftJoin(schema.users, eq(schema.users.id, this.table.actorUserId))
				.where(condition)
				.groupBy(this.table.actorUserId, schema.users.name, this.table.actorName)
				// Equal totals and timestamps (second resolution) fall back to the actor id, so the order is stable.
				.orderBy(desc(count()), desc(max(this.table.createdAt)), asc(this.table.actorUserId))
				.limit(limit),
		]);

		return {
			total,
			actors: actors.map(({ actorName, ...actor }) => ({ ...actor, name: actor.name ?? actorName })),
		};
	}

	/**
	 * The resource types in the log and the administrators who wrote entries, for the audit filter dropdowns.
	 * Each list holds at most `limit` values; entries without an actor do not name an administrator.
	 */
	async findFilterOptions(limit: number) {
		const client = this.database.getClient();
		const [resourceRows, actorRows] = await Promise.all([
			client.selectDistinct({ resourceType: this.table.resourceType }).from(this.table).orderBy(asc(this.table.resourceType)).limit(limit),
			client
				.select({ actorUserId: this.table.actorUserId, name: schema.users.name, actorName: this.table.actorName })
				.from(this.table)
				.leftJoin(schema.users, eq(schema.users.id, this.table.actorUserId))
				.where(isNotNull(this.table.actorUserId))
				.groupBy(this.table.actorUserId, schema.users.name, this.table.actorName)
				// Named administrators come first, by name; accounts that no longer exist follow, by id.
				.orderBy(sql`coalesce(${schema.users.name}, ${this.table.actorName}) is null`, asc(schema.users.name), asc(this.table.actorUserId))
				.limit(limit),
		]);

		return {
			resourceTypes: resourceRows.map((row) => row.resourceType),
			actors: actorRows.flatMap((row) => (row.actorUserId ? [{ actorUserId: row.actorUserId, name: row.name ?? row.actorName }] : [])),
		};
	}

	/** Deletes audit rows older than `cutoff` in bounded batches (daily retention sweep). */
	async pruneOlderThan(cutoff: Date, batchSize?: number): Promise<number> {
		return await pruneBefore({
			table: this.table,
			column: this.table.createdAt,
			idColumn: this.table.id,
			cutoff,
			batchSize,
		});
	}

	/** Deletes `auth.*` security event rows older than `cutoff` in bounded batches (30-day retention). */
	async pruneSecurityEventsOlderThan(cutoff: Date, batchSize?: number): Promise<number> {
		return await pruneBefore({
			table: this.table,
			column: this.table.createdAt,
			idColumn: this.table.id,
			cutoff,
			batchSize,
			extraCondition: like(this.table.resourceType, "auth.%"),
		});
	}
}

function serializeAuditValue(value: unknown): string | null {
	if (value === undefined) return null;

	return JSON.stringify(redactAuditValue(value));
}

function redactAuditValue(value: unknown, key?: string): unknown {
	if (key && isSensitiveKey(key)) return "[REDACTED]";

	if (Array.isArray(value)) return value.map((item) => redactAuditValue(item));

	if (value instanceof Date) return value;

	if (value && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([entryKey, entryValue]) => [entryKey, redactAuditValue(entryValue, entryKey)]));
	}

	return value;
}

function isSensitiveKey(key: string): boolean {
	return sensitiveKeyRegex.test(key);
}

export const adminAuditRepository = new AdminAuditRepository();
