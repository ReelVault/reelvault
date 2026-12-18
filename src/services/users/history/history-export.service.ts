import { type HistoryExportRow, streamHistoryExportRows } from "@/repositories/users/watched-history/history-export.reader";
import { contentRatingPolicyForProfile } from "@/services/users/ratings/content-rating.service";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely, type SafeExecuteContext } from "@/utils/safe-execute/safe-execute.utils";
import { toCsvLine } from "@/utils/text/csv.utils";
import { parseDateRangeBound } from "@/utils/time/time.utils";

/** Literal CSV header: every export has these ten columns in this order. */
export const HISTORY_EXPORT_CSV_HEADER = "title,type,year,season,episode,watchedAt,position,duration,completed,source";

const CONTENT_TYPES = { csv: "text/csv; charset=utf-8", json: "application/json" } as const;
const logger = createLogger("HistoryExportService");

export interface HistoryExportOptions {
	profileId: string;
	format?: string | undefined;
	from?: string | undefined;
	to?: string | undefined;
	signal?: AbortSignal | undefined;
}

export interface HistoryExport {
	body: ReadableStream<Uint8Array>;
	contentType: string;
	filename: string;
}

function parseFormat(format: string | undefined): "csv" | "json" {
	if (format === undefined) return "csv";
	if (format === "csv" || format === "json") return format;

	throw new DomainError("validation", "Unsupported history export format", { code: "history.export.invalid_format" });
}

function parseBound(value: string | undefined, field: "from" | "to"): Date | undefined {
	if (value === undefined) return undefined;

	const date = parseDateRangeBound(value, field);
	if (Number.isNaN(date.getTime())) {
		throw new DomainError("validation", "Invalid history export date", { code: "history.export.invalid_date", params: { field } });
	}

	return date;
}

function exportFilename(profileId: string, format: "csv" | "json", now: Date): string {
	const profile =
		profileId
			.replaceAll(/[^A-Za-z0-9_-]+/g, "-")
			.replaceAll(/^-+|-+$/g, "")
			.slice(0, 64) || "profile";

	return `reelvault-history-${profile}-${now.toISOString().slice(0, 10)}.${format}`;
}

function exportRowText(row: HistoryExportRow, format: "csv" | "json", firstRow: boolean): string {
	return format === "csv" ? `${csvLine(row)}\n` : `${firstRow ? "\n" : ",\n"}${JSON.stringify(row)}`;
}

async function nextExportRow(iterator: AsyncIterator<HistoryExportRow>, signal?: AbortSignal): Promise<IteratorResult<HistoryExportRow>> {
	try {
		return await iterator.next();
	} catch (error) {
		if (signal?.aborted) throwIfAborted(signal);

		throw new DomainError("internal", "Could not read watch history", { code: "history.export.failed", cause: error });
	}
}

function csvLine(row: HistoryExportRow): string {
	return toCsvLine([
		row.title,
		row.type,
		row.year,
		row.season,
		row.episode,
		row.watchedAt,
		row.position,
		row.duration,
		row.completed,
		row.source,
	]);
}

/** Rows batched into one stream chunk encode, so a pull is not one tiny HTTP chunk per row. */
const EXPORT_BATCH_ROWS = 50;

/**
 * Writes up to EXPORT_BATCH_ROWS rows per stream chunk. The header (CSV) or the
 * opening bracket (JSON) is written on the first pull, so an empty export still
 * has a valid body.
 */
export function createExportStream(
	rows: AsyncIterable<HistoryExportRow>,
	format: "csv" | "json",
	signal?: AbortSignal,
): ReadableStream<Uint8Array> {
	const iterator = rows[Symbol.asyncIterator]();
	const encoder = new TextEncoder();
	let first = true;
	let headerWritten = false;

	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				throwIfAborted(signal);
				if (!headerWritten) {
					headerWritten = true;
					if (format === "csv") controller.enqueue(encoder.encode(`${HISTORY_EXPORT_CSV_HEADER}\n`));
					if (format === "json") controller.enqueue(encoder.encode("["));
				}
				await nextBatch(controller);
			} catch (error) {
				if (!signal?.aborted) logger.error("History export stream failed", error, { format });
				throw error;
			}
		},
		async cancel() {
			await iterator.return?.();
		},
	});

	async function nextBatch(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
		const texts: string[] = [];
		let done = false;

		for (let count = 0; count < EXPORT_BATCH_ROWS; count++) {
			throwIfAborted(signal);
			const result = await nextExportRow(iterator, signal);

			if (result.done) {
				done = true;
				break;
			}

			texts.push(exportRowText(result.value, format, first));
			first = false;
		}

		if (done && format === "json") texts.push(first ? "]" : "\n]");
		if (texts.length > 0) controller.enqueue(encoder.encode(texts.join("")));
		if (done) controller.close();
	}
}

export const historyExportService: SafeExecuteContext & { createExport: (options: HistoryExportOptions) => Promise<HistoryExport> } = {
	serviceName: "HistoryExportService",
	logger,

	async createExport(options) {
		return await runSafely(historyExportService, "createExport", async () => {
			const format = parseFormat(options.format);
			const from = parseBound(options.from, "from");
			const to = parseBound(options.to, "to");
			if (from && to && from > to) {
				throw new DomainError("validation", "Invalid history export date range", { code: "history.export.invalid_date_range" });
			}

			// The export renders the same watch records the history list shows, so a
			// title blocked after it was watched stays out of it too.
			const contentRatingPolicy = await contentRatingPolicyForProfile(options.profileId);
			const rows = streamHistoryExportRows({ profileId: options.profileId, from, to, signal: options.signal, contentRatingPolicy });

			return {
				body: createExportStream(rows, format, options.signal),
				contentType: CONTENT_TYPES[format],
				filename: exportFilename(options.profileId, format, new Date()),
			};
		});
	},
};
