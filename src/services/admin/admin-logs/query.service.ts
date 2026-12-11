import type { AdminLogEntry, AdminLogsPage, AdminLogsQuery } from "@reelvault/sdk/common";
import { buildAdminPagination, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { firstId, parseIdList } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { assertDateRange } from "@/utils/time/time.utils";
import { normalizeLower } from "@/utils/types/type.utils";
import { LOG_MAX_PARSED_LINES, LOG_TAIL_BYTES, type LogTailEntry } from "./admin-logs.types";
import {
	buildJsonLogEntry,
	buildPlainLogEntry,
	jsonLogLineMatches,
	type LogWindowFilter,
	parseLogBound,
	plainLogLineMatches,
} from "./filter.utils";
import { readLogTailLines } from "./tail.utils";

/** The filters one log-window read applies to every line. */
function buildLogWindowFilter({
	query,
	targetLevels,
	hasErrorsFilter,
	searchLower,
}: {
	query: AdminLogsQuery | undefined;
	targetLevels: Set<string> | undefined;
	hasErrorsFilter: boolean;
	searchLower: string | undefined;
}): LogWindowFilter {
	const excluded = parseIdList(query?.exclude);
	const excludedLevels = excluded ? new Set(excluded.map((level) => normalizeLower(level))) : undefined;

	return {
		targetLevels,
		hasErrorsFilter,
		searchLower,
		excludedLevels,
		moduleLower: query?.module ? normalizeLower(query.module) : undefined,
		fromMs: parseLogBound(query?.from),
		toMs: parseLogBound(query?.to),
	};
}

/** A caller that already holds the bounded window does not read it a second time. */
async function resolveTail(query: AdminLogsQuery | undefined, tail: LogTailEntry | undefined): Promise<LogTailEntry> {
	return tail ?? (await readLogTailLines(firstId(query?.fileId)));
}

/**
 * Newest-first filtered page of one bounded log tail. The tail reader never
 * loads an unbounded file; filtering happens while walking that window and the
 * page is sliced from matching lines, so every entry before the page is still
 * counted and no post-filtering can shift the page.
 */
export async function getLogs(query?: AdminLogsQuery, tail?: LogTailEntry): Promise<AdminLogsPage> {
	assertDateRange(query?.from, query?.to);

	const fields = parseFields({ fields: query?.fields });
	const { lines, parsed, lowerLines, readOffset } = await resolveTail(query, tail);
	const maxLines = Math.min(lines.length, LOG_MAX_PARSED_LINES);
	const parsedEntries: AdminLogEntry[] = [];

	const searchLower = query?.q ? normalizeLower(query.q) : undefined;
	const targetLevels = query?.level && query.level !== "all" ? new Set(query.level.split(",").map((l) => normalizeLower(l))) : undefined;
	const hasErrorsFilter = targetLevels?.has("errors") ?? false;

	const { page, limit } = resolvePageParams(query ?? {}, { defaultLimit: 100 });
	const windowStart = (page - 1) * limit;
	const windowEnd = windowStart + limit;
	let totalMatching = 0;

	const filter = buildLogWindowFilter({ query, targetLevels, hasErrorsFilter, searchLower });

	for (let i = lines.length - 1; i >= 0 && lines.length - i <= maxLines; i--) {
		const line = lines[i];
		if (!line) continue;

		const obj = parsed[i];
		const lineLower = lowerLines[i] ?? "";
		const matches = obj ? jsonLogLineMatches(obj, lineLower, filter) : plainLogLineMatches(line, lineLower, filter);
		if (!matches) continue;

		// Entries outside the pagination window are counted, never materialized —
		// a broad search can match thousands of lines while the page holds a few.
		if (totalMatching >= windowStart && totalMatching < windowEnd) {
			parsedEntries.push(obj ? buildJsonLogEntry(obj) : buildPlainLogEntry(line, lineLower));
		}

		totalMatching++;
	}

	const meta = buildAdminPagination({ total: totalMatching, page, limit });

	return {
		...meta,
		hasMore: meta.page < meta.totalPages,
		truncated: readOffset > LOG_TAIL_BYTES,
		windowBytes: LOG_TAIL_BYTES,
		data: parsedEntries.map((entry) => applyFields(entry, fields)),
	};
}
