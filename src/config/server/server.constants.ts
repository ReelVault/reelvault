import { join } from "node:path";

import {
	PLUGIN_ACCESS_POLICY_TIMEOUT_MS,
	PLUGIN_ALLOWED_ARTIFACT_CONTENT_TYPES,
	PLUGIN_FFMPEG_MAX_FRAME_DIMENSION,
	PLUGIN_FFMPEG_MAX_SPRITE_FRAMES,
	PLUGIN_FFMPEG_MAX_SPRITE_HEIGHT,
	PLUGIN_FFMPEG_MAX_SPRITE_PIXELS,
	PLUGIN_FFMPEG_MAX_SPRITE_WIDTH,
	PLUGIN_FFMPEG_MIN_FRAME_DIMENSION,
	PLUGIN_HOOK_TIMEOUT_MS,
	PLUGIN_MAX_ARTIFACT_BYTES,
	PLUGIN_MAX_ARTIFACT_TOTAL_BYTES,
	PLUGIN_MAX_BLOB_BYTES,
	PLUGIN_MAX_BLOB_RETENTION_MS,
	PLUGIN_MAX_BLOB_TOTAL_BYTES,
	PLUGIN_MAX_CONTENT_TYPE_LENGTH,
	PLUGIN_MAX_HTTP_ROUTES,
	PLUGIN_MAX_JOBS,
	PLUGIN_MAX_MEDIA_ANALYZERS,
	PLUGIN_MAX_PROVIDERS,
	PLUGIN_MAX_SCHEDULED_TASKS,
	PLUGIN_MAX_STORAGE_KEY_LENGTH,
	PLUGIN_MAX_STORAGE_VALUE_BYTES,
	PLUGIN_MAX_SUBTITLE_PROVIDERS,
	PLUGIN_ROUTE_TIMEOUT_MS,
} from "@reelvault/sdk/common/plugin-runtime-limits";

import { env } from "@/config/env.config";
import { GIB, KIB, MIB } from "@/utils/bytes/bytes.utils";

export const MINUTE = 60_000;

export const HOUR = 60 * MINUTE;

export const DAY = 24 * HOUR;

export const FFMPEG_TIMEOUT_MS = 10 * MINUTE;

/** Boot-time recommendation only — warn, never refuse to start, on older FFmpeg majors. */
export const RECOMMENDED_FFMPEG_MAJOR = 6;

/** Queue priority for library scans: interactive work runs before bulk jobs (lower runs first, default 0). */
export const LIBRARY_SCAN_PRIORITY = -5;

/** Transport ceiling for ordinary request bodies, enforced by Bun after the early body-size gate. */
export const MAX_REQUEST_BODY_BYTES = 50 * MIB;

/** Default ceiling for a streamed backup upload; configurable through `system.database.backupUploadMaxBytes`. */
export const DEFAULT_BACKUP_UPLOAD_MAX_BYTES = 2 * GIB;

/** Hard upper bound accepted by the backup-upload setting and the Bun transport backstop. */
export const MAX_BACKUP_UPLOAD_MAX_BYTES = 16 * GIB;

/** Framing allowance (multipart headers/boundaries) so a file part exactly at the cap still fits the request body. */
export const MULTIPART_FORM_OVERHEAD_BYTES = 64 * KIB;

/** Largest NDJSON marker import body accepted (text/plain, length-bounded by the route schema). */
export const MARKER_IMPORT_MAX_BYTES = 10_000_000;

/** Hard request-body ceiling for the backup upload route and the Bun transport backstop. */
export const MAX_BACKUP_UPLOAD_TRANSPORT_BYTES = MAX_BACKUP_UPLOAD_MAX_BYTES + MULTIPART_FORM_OVERHEAD_BYTES;

/** Largest subtitle file an administrator can upload (SRT, WebVTT or ASS). */
export const SUBTITLE_UPLOAD_MAX_SIZE = MIB;

/** Hard body ceiling for a profile avatar; the route's file schema uses the same value. */
export const PROFILE_AVATAR_UPLOAD_MAX_SIZE = 2 * MIB;

/**
 * Hard deadline for a single filesystem stat. A dead NFS/CIFS mount can hang
 * `stat` indefinitely, which would wedge watcher reconciliation and the removal
 * guard; timing out lets callers treat the storage as unreliable instead.
 */
export const FS_STAT_TIMEOUT_MS = 15_000;

/**
 * A push device not registered for this many days is removed by the daily cleanup. The app registers its token on
 * every start, so a phone that is opened within the window keeps its device.
 */
export const PUSH_DEVICE_STALE_DAYS = 90;

export function daysAgo(days: number) {
	return new Date(Date.now() - days * DAY);
}

/**
 * Static Architectural Constants and Invariants.
 * These are fixed system limits, protocol constraints, filesystem anchors,
 * and security baselines that do not change at runtime.
 */
export const serverConstants = {
	network: {
		// Test runs never accept off-machine connections by accident; a developer
		// who wants LAN access in development still gets the wildcard bind.
		host: env.APP_HOST ?? (env.NODE_ENV === "development" ? "0.0.0.0" : "127.0.0.1"),
		trustedProxyCount: env.APP_TRUSTED_PROXY_COUNT,
		// Idle keep-alive timeout of the HTTP listener. Stream routes raise it per
		// request (Bun's 255 s maximum) and restore it before returning, so the
		// raise never leaks into the idle period.
		idleTimeoutSeconds: 30,
	},
	paths: {
		artifacts: join(env.ROOT_DIR, "artifacts"),
		cache: join(env.ROOT_DIR, "cache"),
		images: join(env.ROOT_DIR, "images"),
		libraries: join(env.ROOT_DIR, "libraries"),
		libraryIcons: join(env.ROOT_DIR, "library-icons"),
		pluginBlobs: join(env.ROOT_DIR, "plugin-blobs"),
		plugins: join(env.ROOT_DIR, "plugins"),
		subtitles: join(env.ROOT_DIR, "subtitles"),
		tasks: join(env.ROOT_DIR, "tasks"),
		transcodes: join(env.ROOT_DIR, "transcodes"),
		downloads: join(env.ROOT_DIR, "downloads"),
		logs: join(env.ROOT_DIR, "logs"),
		logFile: join(env.ROOT_DIR, "logs", "reelvault.log"),
		debugLogFile: join(env.ROOT_DIR, "logs", "debug.log"),
		backups: join(env.ROOT_DIR, "backups"),
		updateState: join(env.ROOT_DIR, "update-state.json"),
		sqlite: join(env.ROOT_DIR, env.DB_FILE_NAME),
	},
	security: {
		hstsMaxAgeSeconds: 31_536_000,
		contentTypeOptions: "nosniff",
		frameOptions: "DENY",
		referrerPolicy: "no-referrer",
		openApiContentSecurityPolicy:
			"default-src 'none'; base-uri 'none'; frame-ancestors 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline' https://cdn.jsdelivr.net; connect-src 'self'; img-src 'self' data: https:",
		defaultContentSecurityPolicy: "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
		/**
		 * SPA served by the server itself (APP_WEB_DIST). Self-hosted assets only;
		 * blob: covers MSE media and hls.js workers, data: inline images, and
		 * 'unsafe-inline' styles cover runtime style attributes. api.dicebear.com
		 * serves the profile avatar previews — the picked avatar is localized to
		 * /v1/images at save time, but the picker grid renders the remote URLs.
		 * Loaded plugins append their declared content sources (plugin.json `csp`);
		 * script-src and style-src stay locked to self.
		 *
		 * The dicebear origin is hardcoded here; making it configurable is a
		 * separate change to the server settings, not a policy tweak.
		 */
		webUiContentSecurityPolicy:
			"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://api.dicebear.com; media-src 'self' blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'",
		/**
		 * Plugin UI assets are static ESM modules, styles and images imported by the
		 * host website; the response CSP only governs a document opened directly on the
		 * asset URL (for example an SVG), so it denies scripting, framing and forms
		 * while keeping the asset renderable as an image. CORS stays separate.
		 */
		pluginUiRoutePrefix: "/v1/plugins/ui/",
		pluginUiContentSecurityPolicy:
			"default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; worker-src 'none'; sandbox; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
		permissionsPolicy: "camera=(), microphone=(), geolocation=()",
		imageRoutePrefix: "/v1/images/",
		/**
		 * Immutable assets of the SPA served by the server itself (APP_WEB_DIST).
		 * A page load pulls dozens of them, and they carry no user data — the
		 * session lookup they would trigger is pure overhead.
		 */
		webAssetRoutePrefix: "/assets/",
		cacheControl: "no-store",
		responseCache: {
			defaultMaxAge: 60,
			catalogMaxAge: 120,
			detailsMaxAge: 300,
		},
	},
	compression: {
		enabled: true,
		/**
		 * node:zlib defaults target one-shot archival payloads, not per-request
		 * API responses: brotli quality 11 costs hundreds of ms of a single core
		 * per 100-500 KB JSON on server-class CPUs. Quality 4 keeps ~95% of the
		 * ratio at a fraction of the cost on any hardware; level-1 gzip is the
		 * same trade for clients without brotli.
		 */
		brotliQuality: 4,
		brotliLgwin: 18,
		gzipLevel: 1,
		minSizeBytes: KIB,
		types: [
			"text/*",
			"application/json",
			"application/javascript",
			"application/xml",
			"application/vnd.apple.mpegurl",
			"application/x-mpegURL",
		],
		excludeTypes: ["image/*", "video/*", "audio/*", "application/octet-stream"],
	},
	requestDedup: {
		enabled: true,
		maxConcurrent: 256,
		/** Cap on how long a deduplicated follower waits for the leader's response. */
		waitTimeoutMs: 30_000,
		/**
		 * In-flight keys are kept verbatim (raw string beats hashing in the A/B
		 * micro suite for realistic key lengths). Pathological requests (giant
		 * cookies/URLs) fall back to a hash so the bounded in-flight map cannot be
		 * amplified into a memory sink. Hardware-independent guard, hence static.
		 */
		rawKeyMaxLength: 2048,
	},
	database: {
		busyTimeoutMs: 5_000,
		filters: { maxValues: 500 },
		fields: { maxLength: 2048, maxFields: 64, maxDepth: 4 },
		/**
		 * Bound-variable budget per chunked query. SQLite allows 32766 variables;
		 * larger chunks cut the statement count for big id lists (a 5000-title
		 * batch reader: 30 statements at 500, 9 at 2000) while staying far from
		 * the limit.
		 */
		queryChunkSize: 2000,
		relationQueryConcurrency: 4,
	},
	stream: {
		framesPerHlsSegment: 24,
	},
	ffmpeg: {
		requiredAudioFilters: ["aresample"] as const,
		/** Boot-time capability probes; a wrapper or dead binary must not block `app.listen`. */
		diagnosticTimeoutMs: 10_000,
	},
	ffprobe: {
		timeoutMs: MINUTE,
		maxOutputBytes: 8 * MIB,
	},
	sharp: {
		maxInputPixels: 40_000_000,
	},
	images: {
		currentOptimizationVersion: 2,
		variants: {
			// effort is resolved at encode time from measured CPU capacity
			// (systemResourcesService.getImageEffort) — no static value here.
			poster: {
				width: 1000,
				height: 1500,
				fit: "cover",
				position: "attention",
				quality: 75,
				withoutEnlargement: true,
			},
			backdrop: {
				width: 1920,
				height: 1080,
				fit: "cover",
				position: "attention",
				quality: 75,
				withoutEnlargement: true,
			},
			// Logos are wide and often transparent: keep the whole image instead of cropping it.
			logo: {
				width: 1000,
				height: 400,
				fit: "inside",
				quality: 85,
				withoutEnlargement: true,
			},
			avatar: {
				width: 512,
				height: 512,
				fit: "cover",
				position: "attention",
				quality: 85,
				withoutEnlargement: true,
			},
			// Library images keep their source aspect ratio: the client decides
			// whether to show them square, 16:9 or anything else.
			library: {
				width: 1024,
				height: 1024,
				fit: "inside",
				quality: 85,
				withoutEnlargement: true,
			},
		} as const,
	},
	application: {
		cleanupConcurrency: 8,
		metadataImageProviderConcurrency: 4,
		metadataImageEnqueueConcurrency: 8,
		metadataPersonImageLimit: 25,
	},
	plugins: {
		storage: {
			maxKeyLength: PLUGIN_MAX_STORAGE_KEY_LENGTH,
			maxValueBytes: PLUGIN_MAX_STORAGE_VALUE_BYTES,
		},
		blobs: {
			maxBlobBytes: PLUGIN_MAX_BLOB_BYTES,
			maxStorageBytes: PLUGIN_MAX_BLOB_TOTAL_BYTES,
			retentionMs: PLUGIN_MAX_BLOB_RETENTION_MS,
			maxContentTypeLength: PLUGIN_MAX_CONTENT_TYPE_LENGTH,
			cleanupConcurrency: 8,
		},
		artifacts: {
			maxSizeBytes: PLUGIN_MAX_ARTIFACT_BYTES,
			// Ceiling for the sum of one plugin's stored artifacts — a runaway
			// generator must not be able to fill the artifacts volume alone.
			maxTotalBytesPerPlugin: PLUGIN_MAX_ARTIFACT_TOTAL_BYTES,
			// Content types a plugin artifact may carry; artifacts are served to
			// clients with this Content-Type, so scripts/markup stay out.
			allowedContentTypes: PLUGIN_ALLOWED_ARTIFACT_CONTENT_TYPES,
			cleanupConcurrency: 8,
		},
		ffmpeg: {
			maxOutputBytes: 10 * MIB,
			minFrameDimension: PLUGIN_FFMPEG_MIN_FRAME_DIMENSION,
			maxFrameDimension: PLUGIN_FFMPEG_MAX_FRAME_DIMENSION,
			maxSpriteFrames: PLUGIN_FFMPEG_MAX_SPRITE_FRAMES,
			maxSpriteWidth: PLUGIN_FFMPEG_MAX_SPRITE_WIDTH,
			maxSpriteHeight: PLUGIN_FFMPEG_MAX_SPRITE_HEIGHT,
			maxSpritePixels: PLUGIN_FFMPEG_MAX_SPRITE_PIXELS,
		},
		providers: {
			detailsCacheMaxSize: 1_000,
			concurrency: 8,
			defaultPriority: 100,
			settingsCacheTtlMs: 30_000,
			/** One provider call may not hold an ingest, admin request or cache load forever. */
			requestTimeoutMs: 20_000,
		},
		subtitles: {
			maxSizeBytes: 20 * MIB,
			supportedFormats: ["ass", "srt", "ssa", "sub", "vtt"] as const,
			providerConcurrency: 8,
		},
		runtime: {
			accessPolicyTimeoutMs: PLUGIN_ACCESS_POLICY_TIMEOUT_MS,
			hookTimeoutMs: PLUGIN_HOOK_TIMEOUT_MS,
			/** Plugin HTTP route handlers run arbitrary code; the request must still answer. */
			routeTimeoutMs: PLUGIN_ROUTE_TIMEOUT_MS,
			/** A stream may outlive the handler deadline, but not this total duration. */
			streamTimeoutMs: 60_000,
			/** One plugin route request keeps at most this much body bytes in memory. */
			maxRouteBodyBytes: MIB,
			/** Metadata and media writes go through core services; one must not hold a caller forever. */
			writeTimeoutMs: 10_000,
		},
		// Per-plugin flood guard for the notifications capability — a buggy plugin
		// must not bury the user's notification feed (0 would disable creation).
		notifications: {
			maxPerDayPerPlugin: 100,
			// Time limit for one external channel's delivery; a channel that does not answer in time is abandoned.
			channelDeliveryTimeoutMs: 15_000,
		},
		// Per-plugin caps on what one plugin may register while it loads. A runaway plugin
		// fails with a registration-limit code instead of growing the route table, job
		// queue or handler maps without bound.
		registration: {
			maxHttpRoutes: PLUGIN_MAX_HTTP_ROUTES,
			maxJobs: PLUGIN_MAX_JOBS,
			maxScheduledTasks: PLUGIN_MAX_SCHEDULED_TASKS,
			maxProviders: PLUGIN_MAX_PROVIDERS,
			maxSubtitleProviders: PLUGIN_MAX_SUBTITLE_PROVIDERS,
			maxMediaAnalyzers: PLUGIN_MAX_MEDIA_ANALYZERS,
		},
		lifecycle: {
			loadTimeoutMs: MINUTE,
			loadConcurrency: 4,
			disposeConcurrency: 8,
			// Per-plugin cap on onDisable/onUnload during process shutdown — well
			// under the plugin step's budget so one hung plugin cannot force-kill the exit.
			unloadTimeoutMs: 5_000,
		},
	},
	workers: {
		scheduling: {
			defaultConcurrency: 1,
			defaultTimeoutMs: 5 * MINUTE,
			defaultAttempts: 3,
			defaultBackoff: { type: "exponential", delayMs: 1_000 } as const,
			defaultRemoveOnComplete: 100,
			defaultRemoveOnFail: 100,
		},
		fixedDefinitions: {
			libraryErrorsCheck: { concurrency: 1, timeoutMs: 6 * HOUR, attempts: 1, removeOnComplete: 100, removeOnFail: 100 },
			libraryScan: { concurrency: 1, timeoutMs: 2 * HOUR, removeOnComplete: 100, removeOnFail: 100 },
			mediaFilesRefreshAll: { concurrency: 1, timeoutMs: 30 * MINUTE, attempts: 1, removeOnComplete: 100, removeOnFail: 100 },
			mediaMatchAuditScan: { concurrency: 1, timeoutMs: 30 * MINUTE, attempts: 1, removeOnComplete: 50, removeOnFail: 50 },
			// Full-catalog CPU scan — one at a time, generous stall timeout.
			mediaFileAuditReport: { concurrency: 1, timeoutMs: HOUR, attempts: 1, removeOnComplete: 50, removeOnFail: 50 },
		},
	},
	api: {
		pagination: {
			maxLimit: 500,
			maxPage: 100_000,
			/**
			 * Hard ceiling on the row offset an offset page may walk: 10,000 rows.
			 * At the 500-row max limit that is page 21; at the default 20-row
			 * limit it is page 501. Offsets are rejected, not clamped, because a
			 * deep OFFSET makes SQLite walk every skipped index entry and a unique
			 * page value would also defeat the count cache. Cursor pagination has
			 * no offset and is the supported way to read deeper.
			 */
			maxOffset: 10_000,
		},
		rateLimit: {
			maxBuckets: 10_000,
			cleanupWindowMs: MINUTE,
			globalWindowMs: MINUTE,
		},
		openapi: {
			enabled: env.OPENAPI_DOCS_ENABLED === "true",
			path: "/openapi",
			title: "ReelVault API",
			description: "REST API for the ReelVault media streaming server.",
			version: "1.0.0",
		},
	},
	auth: {
		appName: "ReelVault",
		// The form Better Auth reads and writes its cookies in: `__Secure-` names marked Secure, unless
		// APP_SECURE=false. What a client receives follows each request's scheme (utils/cookie-scheme.utils.ts),
		// so a plain HTTP client on the LAN still gets a cookie its browser keeps.
		secureCookies: env.APP_SECURE !== "false",
		emailAndPasswordEnabled: true,
		/**
		 * Auth middleware resolves the active profile on every authenticated
		 * request; a short shared TTL avoids one DB round-trip per request.
		 * Bounded below by correctness: profile changes (rename, ownership)
		 * become visible to auth context after at most this long.
		 */
		profileCacheTtlMs: 10_000,
		profileCacheMaxEntries: 1_000,
	},
};
