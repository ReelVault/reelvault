export const SCAN_FINDING_REASONS = [
	"recognition_failed",
	"type_mismatch",
	"no_metadata_match",
	"probe_failed",
	"suspect_match",
	"decode_errors",
] as const;
export type ScanFindingReason = (typeof SCAN_FINDING_REASONS)[number];

/** `scan` — a file a scan could not ingest; `audit` — a suspect metadata match; `decode` — FFmpeg decode errors. */
export const SCAN_FINDING_SOURCES = ["scan", "audit", "decode"] as const;
export type ScanFindingSource = (typeof SCAN_FINDING_SOURCES)[number];
