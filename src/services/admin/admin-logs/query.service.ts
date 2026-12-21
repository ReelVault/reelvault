import type { AdminLogEntry, AdminLogsPage, AdminLogsQuery } from "@reelvault/sdk/common";

import { createPageResponse, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { firstId, parseIdList } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { safeParseJson } from "@/utils/text/json.utils";
import { assertDateRange } from "@/utils/time/time.utils";
import { isRecord, normalizeLower } from "@/utils/types/type.utils";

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

/**
 * The JSON object one walked line parses to, or null for a plain-text line.
 * Malformed JSON and non-object JSON values are plain lines, exactly as when
 * the tail entry parsed each line at append time.
 */
function parseJsonLogLine(line: string): Record<string, unknown> | null {
	const value = safeParseJson(line);

	return isRecord(value) ? value : null;
}

/**
 * One walked line's outcome: whether it matches, and its entry when it falls
 * in the pagination window. A match outside the window is counted by the
 * caller, never materialized — a broad search can match thousands of lines
 * while the page holds a few.
 */
function matchWalkedLogLine(
	line: string,
	filter: LogWindowFilter,
	inWindow: boolean,
	modifiedAtMs: number,
): { matched: boolean; entry: AdminLogEntry | undefined } {
	const obj = parseJsonLogLine(line);

	if (obj) {
		// A JSON line reads its lowercased form only for the search
		// filter; with no search the matchers never look at it.
		const lineLower = filter.searchLower ? normalizeLower(line) : "";
		if (!jsonLogLineMatches(obj, lineLower, filter)) return { matched: false, entry: undefined };

		return { matched: true, entry: inWindow ? buildJsonLogEntry(obj) : undefined };
	}

	const lineLower = normalizeLower(line);
	if (!plainLogLineMatches(line, lineLower, filter)) return { matched: false, entry: undefined };

	return { matched: true, entry: inWindow ? buildPlainLogEntry(line, lineLower, modifiedAtMs) : undefined };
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
	const { lines, readOffset, modifiedAtMs } = await resolveTail(query, tail);
	const maxLines = Math.min(lines.length, LOG_MAX_PARSED_LINES);
	const parsedEntries: AdminLogEntry[] = [];

	const searchLower = query?.q ? normalizeLower(query.q) : undefined;
	const targetLevels = query?.level && query.level !== "all" ? new Set(query.level.split(",").map((l) => normalizeLower(l))) : undefined;
	const hasErrorsFilter = targetLevels?.has("errors") ?? false;

	const pagination = resolvePageParams(query ?? {}, { defaultLimit: 100 });
	const { page, limit } = pagination;
	const windowStart = (page - 1) * limit;
	const windowEnd = windowStart + limit;
	let totalMatching = 0;

	const filter = buildLogWindowFilter({ query, targetLevels, hasErrorsFilter, searchLower });

	for (let i = lines.length - 1; i >= 0 && lines.length - i <= maxLines; i--) {
		const line = lines[i];
		if (!line) continue;

		const inWindow = totalMatching >= windowStart && totalMatching < windowEnd;
		const { matched, entry } = matchWalkedLogLine(line, filter, inWindow, modifiedAtMs);
		if (!matched) continue;

		if (entry) parsedEntries.push(entry);

		totalMatching++;
	}

	const meta = createPageResponse({ total: totalMatching, pagination });

	return {
		...meta,
		hasMore: meta.page < meta.totalPages,
		truncated: readOffset > LOG_TAIL_BYTES,
		windowBytes: LOG_TAIL_BYTES,
		data: parsedEntries.map((entry) => applyFields(entry, fields)),
	};
}
