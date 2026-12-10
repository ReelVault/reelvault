import { join } from "node:path";
import type { ProfilePreferenceDefaults } from "@reelvault/sdk/common";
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

	/** Session cookie Max-Age override (better-auth snapshot: restart to apply). */
	session: {
		get lifetimeDays() {
			return systemSettingsStore.get("auth.sessionLifetimeDays");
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

	/** LAN discovery listener. Read at boot: the socket is bound once, when the server starts. */
	discovery: {
		get enabled(): boolean {
			return systemSettingsStore.get("discovery.enabled");
		},
		get port(): number {
			return systemSettingsStore.get("discovery.port");
		},
	},

	security: serverConstants.security,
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
		get pluginRoleClaims() {
			return systemSettingsStore.get("auth.pluginRoleClaims");
		},
	},
};
