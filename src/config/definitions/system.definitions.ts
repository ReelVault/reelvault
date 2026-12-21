import { env } from "@/config/env.config";
import { DEFAULT_BACKUP_UPLOAD_MAX_BYTES, MAX_BACKUP_UPLOAD_MAX_BYTES } from "@/config/server/server.constants";
import { defineSettings, SystemSettingsCreator } from "@/config/system-settings.utils";

/** Default account session lifetime. The boot-time better-auth config reads the
 * same value before the settings service runs, so keep the two defaults here. */
export const AUTH_SESSION_LIFETIME_DAYS = 7;

/** The setting is in days; better-auth takes seconds. One conversion everywhere. */
export function sessionLifetimeSeconds(days: number): number {
	return Math.round(days * 86_400);
}

export const AUTH_SESSION_LIFETIME_SECONDS = sessionLifetimeSeconds(AUTH_SESSION_LIFETIME_DAYS);

/** Allowed range of the per-account login throttle, shared by the setting and the env-override warning. */
export const LOGIN_ACCOUNT_MAX_ATTEMPTS_RANGE = { min: 3, max: 100 } as const;

const creator = SystemSettingsCreator("system");

export const SYSTEM_SETTINGS_DEFINITIONS = defineSettings(
	creator.number("collections.minimalToShow", 1, Number.MAX_SAFE_INTEGER, 2),

	creator.boolean("auth.allowRegistration", false),
	// Broader registration policy; `off` matches the legacy allowRegistration=false behavior.
	creator.enum("auth.registrationMode", ["off", "open", "invite", "domain_allowlist"], "off"),
	creator.string("auth.registrationAllowedDomains", ""),
	creator.number("auth.registrationInviteTtlHours", 1, 168, 24, { unit: "hours" }),

	creator.number("plugins.providers.detailsCacheTtlMs", 10_000, Number.MAX_SAFE_INTEGER, 300_000, {
		onChange: { class: "cache", invalidate: ["providerDetails"] },
	}),
	creator.string("plugins.http.allowedDomains", ""),
	// How plugin code is hosted: "in-process" keeps every plugin in the server process,
	// "opt-in" runs a plugin in its own Worker only when its manifest declares isolation "worker".
	// Applies to the next plugin load or reload; a change does not restart running plugins.
	creator.enum("plugins.isolation", ["in-process", "opt-in"], "opt-in"),
	// Maximum lifetime of a plugin blob in days — plugin-declared TTLs are capped by it.
	creator.number("plugins.blobs.retentionDays", 1, 365, 30),
	// Per-plugin notifications per day; 0 blocks plugin notifications entirely.
	creator.number("plugins.notifications.maxPerDayPerPlugin", 0, 1000, 100),

	// Aggregation strategy for the metadata card rating. "votes" weights each source by its
	// vote count (log-scaled), "simple" averages every source equally.
	creator.enum("metadata.ratingAggregation", ["votes", "simple"], "votes"),

	// Titles scoring below this threshold are listed as low-confidence matches.
	creator.number("metadata.minMatchScore", 0.45, 1, 0.45),

	creator.number("system.database.operationRetentionDays", 1, 365, 7),
	creator.number("system.logs.retentionDays", 1, 365, 7),
	// Runtime log level; the default follows LOG_LEVEL from the environment.
	creator.enum("system.logs.level", ["trace", "debug", "info", "warn", "error", "fatal"], env.LOG_LEVEL, {
		onChange: { class: "service", services: ["logLevel"] },
	}),

	// Legacy switch kept for compatibility; the mode below is the preferred control.
	creator.boolean("auth.enforceTwoFactor", false, {
		onChange: { class: "service", services: ["twoFactorEnforcement"] },
	}),
	creator.enum("auth.twoFactorMode", ["off", "admins", "all"], "off", {
		onChange: { class: "service", services: ["twoFactorEnforcement"] },
	}),
	creator.number("auth.twoFactorEnrollmentGraceDays", 0, 30, 0, { unit: "days" }),
	// Creates the Kids and Teens profile policies at startup while no policy exists; off keeps the list empty.
	creator.boolean("profiles.policies.seedDefaults", true),
	creator.number("auth.sessionLifetimeDays", 1, 365, AUTH_SESSION_LIFETIME_DAYS, {
		unit: "days",
		onChange: { class: "restart" },
	}),
	// Active sign-in sessions kept per account; completing a login past the cap ends the oldest sessions.
	creator.number("auth.maxSessionsPerAccount", 1, 1000, 20),
	creator.number("auth.rateLimit.loginAccountMaxAttempts", LOGIN_ACCOUNT_MAX_ATTEMPTS_RANGE.min, LOGIN_ACCOUNT_MAX_ATTEMPTS_RANGE.max, 10),
	// Off ignores a plugin identity provider's role claim; on lets it promote an existing account to administrator.
	creator.boolean("auth.pluginRoleClaims", false),

	// 0 keeps the full play history; a positive value prunes older rows in the
	// daily database cleanup (history feeds analytics, insights and wrapped).
	creator.number("system.database.watchedHistoryRetentionDays", 0, 3650, 0),
	// Playback events are analytics data; 0 keeps every event, a positive value
	// prunes older rows in the daily database cleanup.
	creator.number("system.database.playbackEventsRetentionDays", 0, 3650, 0),
	// Audit rows carry JSON snapshots and previously grew unbounded; the daily
	// cleanup prunes rows older than this. 0 = keep everything.
	creator.number("system.database.auditRetentionDays", 0, 3650, 180),
	// Notifications are user-visible and can pile up in a busy installation; the
	// daily cleanup prunes rows older than this. 0 = keep everything.
	creator.number("system.database.notificationRetentionDays", 0, 3650, 180),
	// Update history records install and rollback runs; the daily cleanup prunes
	// runs older than this. 0 = keep everything.
	creator.number("system.database.updateHistoryRetentionDays", 0, 3650, 180),
	creator.number("system.database.backupRetentionCount", 1, 100, 7),
	creator.boolean("system.database.backupUploadEnabled", false),
	creator.number("system.database.backupUploadMaxBytes", 1_048_576, MAX_BACKUP_UPLOAD_MAX_BYTES, DEFAULT_BACKUP_UPLOAD_MAX_BYTES, {
		unit: "bytes",
	}),
	// Offsite backup targets as JSON; the backup-targets service owns validation and secret redaction.
	creator.string("system.database.backupTargets", "[]", { redaction: "structured" }),

	// Default look-back for the admin analytics dashboard when no explicit range
	// is requested (the "all" view).
	creator.number("system.analytics.windowDays", 7, 3650, 90),

	// Shortest interrupted playback (media seconds) the admin analytics count. Finished titles always count.
	creator.number("system.analytics.minPlaySeconds", 0, 3600, 60),

	creator.number("api.pagination.defaultLimit", 5, 100, 20),

	// The single announcement banner as JSON; "" means none. Written only by the
	// dedicated admin endpoint, which owns validation and the id/updatedAt fields.
	creator.string("system.announcement", ""),
);
