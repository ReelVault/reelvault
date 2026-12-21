import { join } from "node:path";

import type { ProfilePreferenceDefaults } from "@reelvault/sdk/common";

import { LOGIN_ACCOUNT_MAX_ATTEMPTS_RANGE } from "@/config/definitions/system.definitions";
import { env } from "@/config/env.config";
import { profileDefaultPreferences } from "@/config/profile-default-preferences.config";
import { DAY, serverConstants } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";

const paths = {
	...serverConstants.paths,
	/** Filesystem Paths Configuration (Dynamic runtime overrides) */
	get cache() {
		return systemSettingsStore.get("paths.cache");
	},
	get transcodes() {
		return systemSettingsStore.get("paths.transcodes");
	},
	get downloads() {
		return systemSettingsStore.get("paths.downloads");
	},
	get backups() {
		return systemSettingsStore.get("paths.backups");
	},
	get logsRetentionDays() {
		return systemSettingsStore.get("system.logs.retentionDays") || 7;
	},
	get imageTmp(): string {
		return join(paths.images, ".tmp");
	},
	get transcodeTmp(): string {
		return join(paths.transcodes, ".tmp");
	},
};

/** Runtime settings for the application platform: paths, database, logs, auth, API and network. */
export const platformConfig = {
	paths,

	/** Runtime logging (level applied live by the settings side effect). */
	logs: {
		get level() {
			return systemSettingsStore.get("system.logs.level");
		},
	},

	/** Database Runtime Retention */
	database: {
		...serverConstants.database,
		get operationRetentionDays() {
			return systemSettingsStore.get("system.database.operationRetentionDays") || 7;
		},
		get operationRetentionMs() {
			const days = systemSettingsStore.get("system.database.operationRetentionDays") || 7;

			return days * DAY;
		},
		get watchedHistoryRetentionDays() {
			return systemSettingsStore.get("system.database.watchedHistoryRetentionDays");
		},
		get playbackEventsRetentionDays() {
			return systemSettingsStore.get("system.database.playbackEventsRetentionDays");
		},
		get auditRetentionDays() {
			return systemSettingsStore.get("system.database.auditRetentionDays");
		},
		get notificationRetentionDays() {
			return systemSettingsStore.get("system.database.notificationRetentionDays");
		},
		get updateHistoryRetentionDays() {
			return systemSettingsStore.get("system.database.updateHistoryRetentionDays");
		},
		get backupRetentionCount() {
			return systemSettingsStore.get("system.database.backupRetentionCount");
		},
	},

	/** Admin analytics look-back (the dashboard's "all" view) */
	analytics: {
		get windowDays() {
			return systemSettingsStore.get("system.analytics.windowDays");
		},

		get minPlaySeconds() {
			return systemSettingsStore.get("system.analytics.minPlaySeconds");
		},
	},

	/** API Pagination */
	api: {
		...serverConstants.api,
		rateLimit: {
			...serverConstants.api.rateLimit,
			// A load-test env hatch, when set, wins over the stored setting.
			get globalMax() {
				return env.REELVAULT_RATE_LIMIT_GLOBAL_MAX ?? systemSettingsStore.get("network.rateLimit.globalMax");
			},
			get routeMultiplier() {
				return env.REELVAULT_RATE_LIMIT_ROUTE_MULTIPLIER ?? systemSettingsStore.get("network.rateLimit.routeMultiplier");
			},
		},
		pagination: {
			...serverConstants.api.pagination,
			get defaultLimit() {
				return systemSettingsStore.get("api.pagination.defaultLimit");
			},
		},
	},

	/** User Profiles Default Preferences */
	profiles: {
		get maxProfilesPerUser(): number {
			return systemSettingsStore.get("profiles.maxProfilesPerUser");
		},
		get defaultPreferences(): ProfilePreferenceDefaults {
			return profileDefaultPreferences();
		},
		policies: {
			get seedDefaults(): boolean {
				return systemSettingsStore.get("profiles.policies.seedDefaults");
			},
		},
	},

	/** Network & Allowed Origins */
	network: {
		...serverConstants.network,
		get allowedOrigins(): string[] {
			return systemSettingsStore.get("network.allowedOrigins");
		},
		get allowedHosts(): string[] {
			return systemSettingsStore.get("network.allowedHosts");
		},
		get trustLocalNetworks(): boolean {
			return systemSettingsStore.get("network.trustLocalNetworks");
		},
		get shareCookiesAcrossSubdomains(): boolean {
			return systemSettingsStore.get("network.shareCookiesAcrossSubdomains");
		},
	},

	security: {
		...serverConstants.security,
		/** `APP_HSTS_MAX_AGE` overrides the one-year HSTS lifetime; 0 turns the header off. */
		get hstsMaxAgeSeconds() {
			return env.APP_HSTS_MAX_AGE ?? serverConstants.security.hstsMaxAgeSeconds;
		},
	},
	compression: serverConstants.compression,

	auth: {
		...serverConstants.auth,
		get enforceTwoFactor() {
			return systemSettingsStore.get("auth.enforceTwoFactor");
		},
		get twoFactorMode() {
			return systemSettingsStore.get("auth.twoFactorMode");
		},
		get twoFactorEnrollmentGraceDays() {
			return systemSettingsStore.get("auth.twoFactorEnrollmentGraceDays");
		},
		get registrationMode() {
			return systemSettingsStore.get("auth.registrationMode");
		},
		get registrationAllowedDomains() {
			return systemSettingsStore.get("auth.registrationAllowedDomains");
		},
		get registrationInviteTtlHours() {
			return systemSettingsStore.get("auth.registrationInviteTtlHours");
		},
		get loginAccountMaxAttempts() {
			return env.REELVAULT_LOGIN_ACCOUNT_MAX_ATTEMPTS ?? systemSettingsStore.get("auth.rateLimit.loginAccountMaxAttempts");
		},
		get maxSessionsPerAccount() {
			return systemSettingsStore.get("auth.maxSessionsPerAccount");
		},
		get pluginRoleClaims() {
			return systemSettingsStore.get("auth.pluginRoleClaims");
		},
	},
};

/**
 * The boot warning for a `REELVAULT_LOGIN_ACCOUNT_MAX_ATTEMPTS` outside the setting's own range, or null when it is
 * unset or in range. The override is a load-test hatch, so it stays honored - but silently changing production
 * behavior is the footgun this names.
 */
export function loginAccountOverrideWarning(value: number | undefined): string | null {
	const { min, max } = LOGIN_ACCOUNT_MAX_ATTEMPTS_RANGE;
	if (value === undefined || (value >= min && value <= max)) return null;

	return `REELVAULT_LOGIN_ACCOUNT_MAX_ATTEMPTS=${value} is outside the ${min}..${max} range of the login throttle setting. Remove it unless this is a load test`;
}
