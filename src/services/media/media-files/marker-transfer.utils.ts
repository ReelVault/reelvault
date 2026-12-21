import { type CreateMediaMarker, CreateMediaMarkerSchema, type MediaMarker } from "@reelvault/sdk/common";
import { Value } from "@sinclair/typebox/value";

import { groupBy } from "@/utils/array/array.utils";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

/** Most markers one export or import handles; a larger one is refused rather than cut short. */
export const MARKER_TRANSFER_MAX_LINES = 50_000;

/** Work between event-loop hand-backs while parsing or serializing: bounds one stall to roughly one slice. */
const MARKER_SLICE_MS = 2;

/** Lines between clock reads: per-line work is sub-µs, so reading the clock every line would dominate. */
const MARKER_SLICE_CHECK_EVERY = 100;

export interface MarkerImportEntry {
	mediaFileId: string;
	marker: CreateMediaMarker;
}

/** Marker fields an import line may carry; the server-owned id and timestamps are ignored. */
const IMPORT_FIELDS = ["type", "startSeconds", "endSeconds", "label", "source", "pluginId"] as const;

/**
 * One marker per line, each carrying its media file id. Server-owned fields (id, timestamps) are left out.
 * The serialization hands the event loop back between slices, so a full export never holds it.
 */
export async function serializeMarkersNdjson(markers: readonly MediaMarker[]): Promise<string> {
	if (markers.length === 0) return "";

	const yieldLoop = createLoopYielder(MARKER_SLICE_MS, { checkEvery: MARKER_SLICE_CHECK_EVERY, primitive: "turn" });
	const lines: string[] = [];
	for (const marker of markers) {
		const pending = yieldLoop();
		if (pending) await pending;

		lines.push(
			JSON.stringify({
				mediaFileId: marker.mediaFileId,
				type: marker.type,
				startSeconds: marker.startSeconds,
				endSeconds: marker.endSeconds,
				label: marker.label,
				source: marker.source,
				pluginId: marker.pluginId,
			}),
		);
	}

	return `${lines.join("\n")}\n`;
}

function invalidLine(lineNumber: number, reason: string, cause?: unknown): DomainError {
	return new DomainError("validation", `Marker line ${lineNumber} is invalid: ${reason}`, {
		cause,
		code: "media.markers_import_invalid",
		params: { line: lineNumber, reason },
	});
}

function parseLine(line: string, lineNumber: number): unknown {
	try {
		return JSON.parse(line);
	} catch (error) {
		throw invalidLine(lineNumber, "not_json", error);
	}
}

/**
 * Parses an NDJSON marker file. Any invalid line refuses the whole file, and the error names the
 * line, so nothing is written from a half-readable file. The parse is pure work that runs before
 * the write transaction, so it hands the event loop back between slices instead of holding it for
 * the whole file.
 */
export async function parseMarkersNdjson(text: string): Promise<MarkerImportEntry[]> {
	const entries: MarkerImportEntry[] = [];
	const yieldLoop = createLoopYielder(MARKER_SLICE_MS, { checkEvery: MARKER_SLICE_CHECK_EVERY, primitive: "turn" });

	for (const [index, raw] of text.split("\n").entries()) {
		const pending = yieldLoop();
		if (pending) await pending;

		const line = raw.trim();
		if (line === "") continue;

		const lineNumber = index + 1;
		if (entries.length >= MARKER_TRANSFER_MAX_LINES) {
			throw new DomainError("validation", `A marker import holds at most ${MARKER_TRANSFER_MAX_LINES} markers`, {
				code: "media.markers_import_too_large",
				params: { limit: MARKER_TRANSFER_MAX_LINES },
			});
		}

		const parsed = parseLine(line, lineNumber);
		if (!isRecord(parsed)) throw invalidLine(lineNumber, "not_an_object");

		const mediaFileId = parsed.mediaFileId;
		if (typeof mediaFileId !== "string" || mediaFileId.trim() === "") throw invalidLine(lineNumber, "media_file_id_missing");

		// Null means "not set" in an export (an unlabelled marker has `label: null`), so it is dropped, not sent.
		const candidate: Record<string, unknown> = {};
		for (const field of IMPORT_FIELDS) {
			const value = parsed[field];
			if (value !== undefined && value !== null) candidate[field] = value;
		}

		if (!Value.Check(CreateMediaMarkerSchema, candidate)) throw invalidLine(lineNumber, "invalid_marker");
		if (candidate.endSeconds < candidate.startSeconds) throw invalidLine(lineNumber, "end_before_start");

		entries.push({ mediaFileId: mediaFileId.trim(), marker: candidate });
	}

	return entries;
}

/** Markers per media file, in file order: each file's markers are replaced as one set. */
export function groupMarkersByMediaFile(entries: readonly MarkerImportEntry[]): Map<string, CreateMediaMarker[]> {
	return groupBy(
		entries,
		(entry) => entry.mediaFileId,
		(entry) => entry.marker,
	);
}
