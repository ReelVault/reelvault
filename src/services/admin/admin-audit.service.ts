import type {
	AdminAuditEntry,
	AdminAuditOptions,
	AdminAuditPage,
	AdminAuditSummary,
	FieldsQuery,
	Logger,
	PaginationQuery,
} from "@reelvault/sdk/common";
import { buildAdminPagination, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import {
	type AdminAuditFilters,
	type AdminAuditInsert,
	type AdminAuditQuery,
	type AdminAuditRepository,
	adminAuditRepository,
} from "@/repositories/admin-audit.repository";
import { getStampedClientIp } from "@/utils/client-ip.utils";
import { buildCsvExport, toCsvLine } from "@/utils/csv.utils";
import { DomainError } from "@/utils/domain.errors";
import { safeParseJson } from "@/utils/json.utils";
import { createLogger } from "@/utils/logger.utils";
import { detachCatching } from "@/utils/promise.utils";
import { runSafely } from "@/utils/safe-execute.utils";
import { assertDateRange, formatDateOnly } from "@/utils/time.utils";
import type { AdminAuditContext, AdminAuditRecord } from "./audit-context.types";

/** Largest audit export; a wider one is refused, so an export never silently drops entries. */
export const AUDIT_EXPORT_MAX_ENTRIES = 10_000;

/** Most values each audit filter dropdown lists. */
const AUDIT_FILTER_OPTIONS_LIMIT = 200;

const AUDIT_CSV_HEADER =
	"id,createdAt,actorUserId,action,resourceType,resourceId,resourceName,summary,requestId,ipAddress,userAgent,before,after";

type AdminAuditRow = Awaited<ReturnType<AdminAuditRepository["findMany"]>>["data"][number];

/**
 * Flattens the caller context into the columns the audit log stores, so the
 * data layer never sees a request header. The request id falls back to the
 * header the request carried.
 */
function toAuditInsert(record: AdminAuditRecord): AdminAuditInsert {
	const context = record.context;

	const pluginName = context?.sourcePluginId ? `plugin:${context.sourcePluginId}` : undefined;

	return {
		action: record.action,
		resourceType: record.resourceType,
		resourceId: record.resourceId,
		resourceName: pluginName ?? record.resourceName,
		summary: pluginName ?? record.summary,
		before: record.before,
		after: record.after,
		actorUserId: context?.actorUserId,
		requestId: context?.requestId ?? context?.headers?.get("x-request-id") ?? undefined,
		ipAddress: getStampedClientIp(context?.headers) ?? undefined,
		userAgent: context?.headers?.get("user-agent") ?? undefined,
	};
}

function toAuditEntry(entry: AdminAuditRow): AdminAuditEntry {
	return {
		id: entry.id,
		actorUserId: entry.actorUserId,
		action: entry.action,
		resourceType: entry.resourceType,
		resourceId: entry.resourceId,
		resourceName: entry.resourceName,
		summary: entry.summary,
		before: safeParseJson(entry.beforeJson),
		after: safeParseJson(entry.afterJson),
		requestId: entry.requestId,
		ipAddress: entry.ipAddress,
		userAgent: entry.userAgent,
		createdAt: entry.createdAt.toISOString(),
	} satisfies AdminAuditEntry;
}

/** A snapshot cell: JSON text, or empty when the entry has none. */
function jsonCell(value: unknown): string {
	return value === undefined || value === null ? "" : JSON.stringify(value);
}

export const adminAuditService = {
	serviceName: "AdminAuditService",
	logger: createLogger("AdminAuditService"),

	async record(record: AdminAuditRecord): Promise<void> {
		await adminAuditRepository.insert(toAuditInsert(record));
	},

	/** Activity per administrator for the filters, busiest first; `limit` caps how many administrators are listed. */
	async getSummary(query: AdminAuditFilters & { limit?: number | undefined }): Promise<AdminAuditSummary> {
		return await runSafely(adminAuditService, "getSummary", async () => {
			const { limit, ...filters } = query;
			const pagination = resolvePageParams({ limit }, { defaultLimit: 20, maxLimit: 50 });
			const result = await adminAuditRepository.summarizeByActor(filters, pagination.limit);

			return {
				total: result.total,
				actors: result.actors.map((actor) => ({
					actorUserId: actor.actorUserId,
					name: actor.name,
					total: actor.total,
					creates: actor.creates,
					updates: actor.updates,
					deletes: actor.deletes,
					lastAt: actor.lastAt ? new Date(actor.lastAt).toISOString() : null,
				})),
			};
		});
	},

	async getAll(query: AdminAuditQuery & PaginationQuery): Promise<AdminAuditPage> {
		return await runSafely(adminAuditService, "getAll", async () => {
			assertDateRange(query.from, query.to);

			const pagination = resolvePageParams(query, { defaultLimit: 50 });
			const result = await adminAuditRepository.findMany({ ...query, page: pagination.page, limit: pagination.limit });
			const fields = parseFields({ fields: query.fields });

			const meta = buildAdminPagination({ total: result.total, page: pagination.page, limit: pagination.limit });

			return {
				...meta,
				hasMore: meta.page < meta.totalPages,
				data: result.data.map((entry) => applyFields(toAuditEntry(entry), fields)),
			};
		});
	},

	/** The resource types and administrators the audit filter dropdowns offer. */
	async getFilterOptions(): Promise<AdminAuditOptions> {
		return await runSafely(adminAuditService, "getFilterOptions", () => adminAuditRepository.findFilterOptions(AUDIT_FILTER_OPTIONS_LIMIT));
	},

	/** The entries matching the filters, as CSV or JSON Lines; an export past the cap is refused. */
	exportEntries(query: AdminAuditQuery & { format?: "csv" | "jsonl" | undefined }) {
		return runSafely(adminAuditService, "exportEntries", async () => {
			assertDateRange(query.from, query.to);
			const { format = "csv", ...filters } = query;
			const result = await adminAuditRepository.findMany({ ...filters, page: 1, limit: AUDIT_EXPORT_MAX_ENTRIES + 1 });
			if (result.data.length > AUDIT_EXPORT_MAX_ENTRIES) {
				throw new DomainError("validation", `The audit export holds at most ${AUDIT_EXPORT_MAX_ENTRIES} entries; narrow the filters`, {
					code: "admin.audit.export_too_large",
					params: { limit: AUDIT_EXPORT_MAX_ENTRIES },
				});
			}

			const entries = result.data.map(toAuditEntry);
			const filename = `audit-${formatDateOnly(new Date(), "utc")}.${format}`;
			if (format === "jsonl") {
				const lines = entries.map((entry) => JSON.stringify(entry));

				return {
					body: lines.length > 0 ? `${lines.join("\n")}\n` : "",
					contentType: "application/x-ndjson; charset=utf-8",
					filename,
				};
			}

			const rows = entries.map((entry) =>
				toCsvLine([
					entry.id,
					entry.createdAt,
					entry.actorUserId,
					entry.action,
					entry.resourceType,
					entry.resourceId,
					entry.resourceName,
					entry.summary,
					entry.requestId,
					entry.ipAddress,
					entry.userAgent,
					jsonCell(entry.before),
					jsonCell(entry.after),
				]),
			);

			return buildCsvExport(AUDIT_CSV_HEADER, rows, filename);
		});
	},
};

interface AuditedUpdateParams<T> {
	logger: Logger;
	resourceType: string;
	resourceId: string;
	/** Entity label used in the not-found error (e.g. "Metadata"). */
	entityName: string;
	before: () => Promise<unknown>;
	update: () => Promise<T>;
	/** Runs after a successful update, before the audit record (etag invalidation, plugin events, sidecar sync). */
	afterUpdate?: (result: NonNullable<T>) => void | Promise<void>;
	context?: AdminAuditContext | undefined;
}

/**
 * Audited update skeleton: before-snapshot → update → not-found assert →
 * post-hooks → fire-and-forget audit record. The not-found assert mirrors
 * `assertFound` (same `entity.not_found` error contract).
 */
export async function auditedUpdate<T>(params: AuditedUpdateParams<T>): Promise<NonNullable<T>> {
	const { logger, resourceType, resourceId, entityName } = params;
	// awaits: sequential — the before snapshot is read before the update changes the row
	const before = await params.before();
	const result = await params.update();
	if (result === null || result === undefined) {
		throw new DomainError("not_found", `${entityName} not found: ${resourceId}`, {
			code: "entity.not_found",
			params: { entityType: entityName, entityId: resourceId },
		});
	}

	await params.afterUpdate?.(result);

	recordAuditSafe(
		{
			action: "update",
			resourceType,
			resourceId,
			before,
			after: result,
			context: params.context,
		},
		logger,
	);

	return result;
}

/**
 * Fire-and-forget audit log record — catches and logs errors instead of
 * propagating. Deliberately a free function taking the caller's logger: an
 * audit failure is attributed to the service that attempted the write, not to
 * AdminAuditService.
 */
export function recordAuditSafe(entry: AdminAuditRecord, logger: Logger): void {
	detachCatching(adminAuditService.record(entry), (error) => logger.warn("Audit log failed", { error }));
}

/** Audits an edit: the snapshot before and after it, written under the caller's logger like `recordAuditSafe`. */
export function recordUpdateAudit(logger: Logger, entry: Omit<AdminAuditRecord, "action">): void {
	recordAuditSafe({ ...entry, action: "update" }, logger);
}

interface AuditedChangeParams<TChange, TAfter = TChange> {
	logger: Logger;
	resourceType: string;
	resourceId: string;
	/** The snapshot before the change. */
	before: unknown;
	/** The change itself; returns the state after it. */
	change: () => Promise<TChange>;
	/** What the audit records as the state after the change — the change's result by default. */
	after?: ((result: TChange) => TAfter) | undefined;
	context?: AdminAuditContext | undefined;
}

/**
 * A change with an audit entry: the before snapshot, the change, and the audit
 * record of the result. The admin settings services all follow adminAuditService shape, and
 * each of them wrote the three steps out again.
 */
export async function auditedChange<TChange, TAfter = TChange>(params: AuditedChangeParams<TChange, TAfter>): Promise<TChange> {
	const result = await params.change();
	recordUpdateAudit(params.logger, {
		resourceType: params.resourceType,
		resourceId: params.resourceId,
		before: params.before,
		after: params.after ? params.after(result) : result,
		context: params.context,
	});

	return result;
}

/**
 * Fields projection for an update's "before" audit snapshot: the fields being
 * written plus whatever the caller asked the "after" snapshot to contain.
 * Fetching the full relation graph just to JSON-serialize it into the audit log
 * cost 4-10 extra queries per admin edit; unchanged fields keep their values.
 */
export function auditBeforeFields<F extends string>(body: object, query?: FieldsQuery<F>): FieldsQuery {
	const parts = new Set<string>(["id"]);
	for (const key of Object.keys(body)) parts.add(key);

	for (const field of (query?.fields ?? "").split(",")) {
		const trimmed = field.trim();
		if (trimmed) parts.add(trimmed);
	}

	return { fields: [...parts].join(",") };
}
