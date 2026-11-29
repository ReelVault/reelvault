import { env } from "@/config/env.config";
import { SystemSettingsCreator } from "@/config/system-settings.utils";

/** Default account session lifetime. The boot-time better-auth config reads the
 * same value before the settings service runs, so keep the two defaults here. */
export const AUTH_SESSION_LIFETIME_DAYS = 7;

/** The setting is in days; better-auth takes seconds. One conversion everywhere. */
export function sessionLifetimeSeconds(days: number): number {
	return Math.round(days * 86_400);
}

export const AUTH_SESSION_LIFETIME_SECONDS = sessionLifetimeSeconds(AUTH_SESSION_LIFETIME_DAYS);

const creator = SystemSettingsCreator("system");

export const SYSTEM_SETTINGS_DEFINITIONS = {
	"collections.minimalToShow": creator.number("collections.minimalToShow", 1, Number.MAX_SAFE_INTEGER, 2),

	"auth.allowRegistration": creator.boolean("auth.allowRegistration", false),

	"plugins.providers.detailsCacheTtlMs": creator.number("plugins.providers.detailsCacheTtlMs", 10_000, Number.MAX_SAFE_INTEGER, 300_000),
	"plugins.http.allowedDomains": creator.string("plugins.http.allowedDomains", ""),
	// Maximum lifetime of a plugin blob in days — plugin-declared TTLs are capped by it.
	"plugins.blobs.retentionDays": creator.number("plugins.blobs.retentionDays", 1, 365, 30),
	// Per-plugin notifications per day; 0 blocks plugin notifications entirely.
	"plugins.notifications.maxPerDayPerPlugin": creator.number("plugins.notifications.maxPerDayPerPlugin", 0, 1000, 100),

	// Aggregation strategy for the metadata card rating. "votes" weights each source by its
	// vote count (log-scaled), "simple" averages every source equally.
	"metadata.ratingAggregation": creator.enum("metadata.ratingAggregation", ["votes", "simple"], "votes"),

	// Titles scoring below this threshold are listed as low-confidence matches.
	"metadata.minMatchScore": creator.number("metadata.minMatchScore", 0.45, 1, 0.45),

	"system.database.operationRetentionDays": creator.number("system.database.operationRetentionDays", 1, 365, 7),
	"system.logs.retentionDays": creator.number("system.logs.retentionDays", 1, 365, 7),
	// Runtime log level; the default follows LOG_LEVEL from the environment.
	"system.logs.level": creator.enum("system.logs.level", ["trace", "debug", "info", "warn", "error", "fatal"], env.LOG_LEVEL),

	// Require every account to have TOTP configured before sign-in is accepted.
	"auth.enforceTwoFactor": creator.boolean("auth.enforceTwoFactor", false),
	"auth.sessionLifetimeDays": creator.number("auth.sessionLifetimeDays", 1, 365, AUTH_SESSION_LIFETIME_DAYS, {
		unit: "days",
		restartRequired: true,
	}),
	"auth.rateLimit.loginAccountMaxAttempts": creator.number("auth.rateLimit.loginAccountMaxAttempts", 3, 100, 10),

	// 0 keeps the full play history; a positive value prunes older rows in the
	// daily database cleanup (history feeds analytics, insights and wrapped).
	"system.database.watchedHistoryRetentionDays": creator.number("system.database.watchedHistoryRetentionDays", 0, 3650, 0),
	// Playback events are analytics data; 0 keeps every event, a positive value
	// prunes older rows in the daily database cleanup.
	"system.database.playbackEventsRetentionDays": creator.number("system.database.playbackEventsRetentionDays", 0, 3650, 0),
	// Audit rows carry JSON snapshots and previously grew unbounded; the daily
	// cleanup prunes rows older than this. 0 = keep everything.
	"system.database.auditRetentionDays": creator.number("system.database.auditRetentionDays", 0, 3650, 180),
	"system.database.backupRetentionCount": creator.number("system.database.backupRetentionCount", 1, 100, 7),
	"system.database.backupUploadEnabled": creator.boolean("system.database.backupUploadEnabled", false),
	// Offsite backup targets as JSON; the backup-targets service owns validation and secret redaction.
	"system.database.backupTargets": creator.string("system.database.backupTargets", "[]"),

	// Default look-back for the admin analytics dashboard when no explicit range
	// is requested (the "all" view).
	"system.analytics.windowDays": creator.number("system.analytics.windowDays", 7, 3650, 90),

	// Shortest interrupted playback (media seconds) the admin analytics count. Finished titles always count.
	"system.analytics.minPlaySeconds": creator.number("system.analytics.minPlaySeconds", 0, 3600, 60),

	"api.pagination.defaultLimit": creator.number("api.pagination.defaultLimit", 5, 100, 20),

	// The single announcement banner as JSON; "" means none. Written only by the
	// dedicated admin endpoint, which owns validation and the id/updatedAt fields.
	"system.announcement": creator.string("system.announcement", ""),
} as const;
