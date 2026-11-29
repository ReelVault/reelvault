import { SystemSettingsCreator } from "@/config/system-settings.utils";

const creator = SystemSettingsCreator("scanning");

export const SCAN_MODE_OPTIONS = ["full", "incremental"] as const;
export type ScanMode = (typeof SCAN_MODE_OPTIONS)[number];

export const SCANNING_SETTINGS_DEFINITIONS = {
	// Full re-probes every file on each scan; incremental re-probes only new
	// files and files whose size or mtime drifted. Unset keeps the full scan.
	"scanning.scanMode": creator.enum("scanning.scanMode", [...SCAN_MODE_OPTIONS], "full"),
	"scanning.autoWatcherEnabled": creator.boolean("scanning.autoWatcherEnabled", true),
	"scanning.autoWatcherDelaySeconds": creator.number("scanning.autoWatcherDelaySeconds", 2, 600, 30),
	"scanning.autoWatcherCooldownSeconds": creator.number("scanning.autoWatcherCooldownSeconds", 0, 3600, 120),
	// NAS/NFS paths and inotify-exhausted hosts can fail to watch; those paths are
	// rescanned on this interval so new files still appear. 0 disables the fallback.
	"scanning.watcherFallbackIntervalMinutes": creator.number("scanning.watcherFallbackIntervalMinutes", 0, 1440, 30),

	// Belt-and-braces for mounts where inotify never fires and no watcher error is
	// raised (so the per-path fallback is never armed): rescans every library on
	// this interval. 0 disables it.
	"scanning.scheduledScanIntervalHours": creator.number("scanning.scheduledScanIntervalHours", 0, 168, 0),

	// 0 = auto: derived from measured CPU capacity (see system-resources.service).
	// A static default here would bypass the hardware-adaptive sizing entirely.
	"scanning.concurrency": creator.number("scanning.concurrency", 0, 32, 0),
	// Per library path, in milliseconds: a path whose walk takes longer is skipped for this scan.
	"scanning.pathScanTimeoutMs": creator.number("scanning.pathScanTimeoutMs", 10_000, 3_600_000, 120_000, { unit: "ms" }),
	"scanning.ffprobeConcurrency": creator.number("scanning.ffprobeConcurrency", 0, 16, 0),

	"ffprobe.path": creator.string("ffprobe.path", "ffprobe"),

	// Video containers the scanner treats as media candidates. Kept as a setting so
	// exotic or uncommon containers can be enabled without a release.
	"scanning.supportedVideoExtensions": creator.stringArray("scanning.supportedVideoExtensions", [
		".mp4",
		".mkv",
		".avi",
		".mov",
		".m4v",
		".webm",
		".wmv",
		".flv",
		".m2ts",
		".mts",
		".vob",
		".ogv",
		".3gp",
		".3g2",
		".f4v",
		".mpeg",
		".mpg",
		".mpe",
		".asf",
		".rm",
		".rmvb",
		".divx",
	]),

	// Wildcard patterns (`*`, `?`) matched against the scan-relative path and the
	// file name — anything matching is skipped before ingest (samples, extras, junk).
	"scanning.ignorePatterns": creator.stringArray("scanning.ignorePatterns", []),
} as const;
