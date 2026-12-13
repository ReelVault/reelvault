import type { ImportSystemSettings, SystemSettingItemView, SystemSettingsExport } from "@reelvault/sdk/common";
import type { SettingsUpdateCandidate } from "@reelvault/sdk/plugin";
import { rateLimitOverrideIssues } from "@/config/rate-limit-overrides.utils";
import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import {
	isSystemSettingKey,
	SETTING_KEYS,
	SYSTEM_SETTINGS,
	type SystemSettingKey,
	type SystemSettingValue,
} from "@/config/system-settings.definitions";
import { serializeSettingValue, systemSettingsStore } from "@/config/system-settings.store";
import type { SettingGroup } from "@/config/system-settings.types";
import { assertFFMpegAvailable } from "@/integrations/ffmpeg/ffmpeg.environment";
import { assertFFProbeAvailable } from "@/integrations/ffprobe/ffprobe.environment";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { providerService } from "@/plugins/capabilities/provider.service";
import { type SystemSettingRow, systemSettingsRepository } from "@/repositories/admin/system-settings.repository";
import { usersRepository } from "@/repositories/users/users.repository";
import { refreshFfmpegCapabilities } from "@/services/admin/admin-diagnostics/admin-ffmpeg-capabilities.service";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import {
	BACKUP_TARGETS_SETTING_KEY,
	parseBackupTargets,
	redactSettingValue,
	sealBackupTargetSecrets,
} from "@/services/admin/database/backup-targets/backup-targets.validator";
import { libraryWatcherService } from "@/services/libraries/watching/library-watcher.service";
import { isKnownNotificationCategory } from "@/services/notifications/preferences/notification-categories.policy";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { assertHookChangesAllowed, hookCandidateInvalid, PLUGIN_HOOK_NAMES, pluginHookBus } from "@/system/extensions/plugin.hooks";
import { resourceAllocator } from "@/system/resource-allocator.service";
import { serverRescueService } from "@/system/server-rescue.service";
import { toMap } from "@/utils/array/array.utils";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger, setLogLevel } from "@/utils/logging/logger.utils";
import { isRecord } from "@/utils/types/type.utils";

/** The rows read at init, pinned to the store revision they were loaded with. */
interface CachedSettingRows {
	revision: number;
	rowsByKey: Map<string, SystemSettingRow>;
}

/**
 * Strict validation of a client-supplied value: an invalid value must fail the
 * request instead of silently persisting the definition default over the
 * configured one. The update path and the import preview share it, so a plan
 * can never accept a value the apply step refuses.
 */
export function parseSettingValue<K extends SystemSettingKey>(key: K, rawValue: unknown): SystemSettingValue<K> {
	const def = SYSTEM_SETTINGS[key];
	const parsedValue = def.validate(serializeSettingValue(rawValue));
	if (parsedValue === null) {
		throw new DomainError("validation", `Invalid value for setting "${key}"`, {
			code: "admin.settings.invalid_value",
			params: { key, ...(def.min === undefined ? {} : { min: def.min }), ...(def.max === undefined ? {} : { max: def.max }) },
		});
	}

	return parsedValue;
}

class SystemSettingsService {
	readonly serviceName = "SystemSettingsService";
	readonly logger = createLogger("SystemSettingsService");

	private isInitialized = false;
	// Dedupes concurrent init() calls: without it two parallel requests
	// would run repository.list() + populateCache() twice before the first init() finished.
	private initPromise: Promise<void> | null = null;
	private rowsCache: CachedSettingRows | null = null;

	init(): Promise<void> {
		if (this.isInitialized) return Promise.resolve();

		this.initPromise ??= this.runInit();

		return this.initPromise;
	}

	private async runInit(): Promise<void> {
		try {
			const rows = await systemSettingsRepository.list();
			this.populateCache(rows);
			// The init rows are exactly what getAll() needs for rowMeta — keep them
			// instead of reading the table a second time on the first dashboard load.
			this.rowsCache = { revision: systemSettingsStore.revision, rowsByKey: toMap(rows, (row) => row.key) };
			this.isInitialized = true;
			this.logger.info("System settings initialized from database", { count: rows.length });
		} catch (error) {
			this.logger.warn("Could not load system settings from database, using defaults", { error });
		} finally {
			// Lets the next init() retry if the previous attempt failed.
			this.initPromise = null;
		}
	}

	private populateCache(rows: SystemSettingRow[]): void {
		systemSettingsStore.clearRuntimeValues();
		for (const row of rows) {
			if (!isSystemSettingKey(row.key)) continue;

			try {
				systemSettingsStore.setParsedRuntimeValue(row.key, SYSTEM_SETTINGS[row.key].parse(row.value));
			} catch (error) {
				this.logger.warn("Failed to parse setting value, using default", { key: row.key, error });
			}
		}
	}

	get<K extends SystemSettingKey>(key: K): SystemSettingValue<K> {
		return systemSettingsStore.get(key);
	}

	/** Rows for rowMeta: reuse the init read until a write changes the store, then reload. */
	private async rowsForMetadata(): Promise<Map<string, SystemSettingRow>> {
		const revision = systemSettingsStore.revision;
		if (this.rowsCache?.revision === revision) return this.rowsCache.rowsByKey;

		const rowsByKey = toMap(await systemSettingsRepository.list(), (row) => row.key);
		this.rowsCache = { revision, rowsByKey };

		return rowsByKey;
	}

	async getAll(): Promise<Record<SettingGroup, SystemSettingItemView[]>> {
		// awaits: sequential — init must load the store before row metadata is read from it
		await this.init();
		const rowsByKey = await this.rowsForMetadata();

		const grouped: Record<SettingGroup, SystemSettingItemView[]> = {
			resources: [],
			downloads: [],
			streaming: [],
			scanning: [],
			markers: [],
			trickplay: [],
			images: [],
			workers: [],
			playback_defaults: [],
			system: [],
			network: [],
		};

		for (const key of SETTING_KEYS) {
			const def = SYSTEM_SETTINGS[key];
			const { value, isCustom } = systemSettingsStore.getWithMeta(key);

			const row = rowsByKey.get(key);
			const rowMeta: { updatedAt?: string; lastModifiedBy?: string | null } = {};
			if (row) {
				rowMeta.updatedAt = new Date(row.updatedAt).toISOString();
				rowMeta.lastModifiedBy = row.lastModifiedBy;
			}
			grouped[def.group].push({
				key,
				group: def.group,
				type: def.type,
				value: redactSettingValue(key, value),
				...rowMeta,
				default: redactSettingValue(key, def.default),
				isCustom,
				...(def.options ? { options: def.options } : {}),
				...(def.min === undefined ? {} : { min: def.min }),
				...(def.max === undefined ? {} : { max: def.max }),
				...(def.unit === undefined ? {} : { unit: def.unit }),
				...(def.restartRequired ? { restartRequired: true } : {}),
			});
		}

		return grouped;
	}

	/** Every setting's current value, versioned so an import can refuse any other format. */
	async exportSettings(): Promise<SystemSettingsExport> {
		await this.init();

		const settings: Record<string, unknown> = {};
		for (const key of SETTING_KEYS) settings[key] = redactSettingValue(key, systemSettingsStore.get(key));

		return { format: "reelvault.settings", formatVersion: 1, exportedAt: new Date().toISOString(), settings };
	}

	/** Goes through the same validation as a manual update, so one unknown key or invalid value refuses the whole file. */
	async importSettings(body: ImportSystemSettings, context?: AdminAuditContext) {
		return await this.updateSettings(body.settings, context);
	}

	private parseAndSerialize<K extends SystemSettingKey>(
		key: K,
		rawValue: unknown,
	): { parsedValue: SystemSettingValue<K>; finalSerialized: string } {
		const parsedValue = parseSettingValue(key, rawValue);

		const serialized = SYSTEM_SETTINGS[key].serialize(parsedValue);

		return { parsedValue, finalSerialized: key === BACKUP_TARGETS_SETTING_KEY ? sealBackupTargetSecrets(serialized) : serialized };
	}

	/**
	 * Runs `beforeSettingsUpdate` and returns the changes to apply. A plugin may drop a key or change a value it was
	 * given, but a key it was not given is refused, and every changed value must pass the same validation as client input.
	 */
	private async runBeforeSettingsUpdate(updates: Record<string, unknown>): Promise<Record<string, unknown>> {
		const hook = PLUGIN_HOOK_NAMES.settingsUpdate;
		// No handler can change the update, and the caller below only reads the returned record.
		if (!pluginHookBus.hasHandlers(hook)) return updates;

		const original: SettingsUpdateCandidate = { changes: { ...updates } };
		const candidate = await pluginHookBus.run(hook, original);
		if (candidate === original) return updates;

		assertHookChangesAllowed(hook, original, candidate, ["changes"]);

		const changes: unknown = candidate.changes;
		if (!isRecord(changes)) throw hookCandidateInvalid(hook, "changes");

		for (const [key, value] of Object.entries(changes)) {
			if (!Object.hasOwn(updates, key)) throw hookCandidateInvalid(hook, key);
			if (Bun.deepEquals(updates[key], value)) continue;

			try {
				const settingKey = toSettingKey(key);
				const { parsedValue } = this.parseAndSerialize(settingKey, value);
				await assertSettingAllowed(settingKey, parsedValue);
			} catch (error) {
				if (error instanceof DomainError && error.category === "validation") throw hookCandidateInvalid(hook, key);

				throw error;
			}
		}

		return changes;
	}

	async updateSettings(
		requested: Record<string, unknown>,
		context?: AdminAuditContext,
	): Promise<Record<SettingGroup, SystemSettingItemView[]>> {
		// awaits: sequential — the stored settings are loaded before a plugin's changes are validated against them
		await this.init();
		const updates = await this.runBeforeSettingsUpdate(requested);

		const dbEntries: Array<{ key: string; value: string }> = [];
		const prunedKeys: SystemSettingKey[] = [];
		const beforeValues: Record<string, unknown> = {};
		const afterValues = new Map<SystemSettingKey, SystemSettingValue<SystemSettingKey>>();

		for (const [rawKey, rawValue] of Object.entries(updates)) {
			const key = toSettingKey(rawKey);
			const { parsedValue, finalSerialized } = this.parseAndSerialize(key, rawValue);
			await assertSettingAllowed(key, parsedValue);

			// Record "before" only after successful parsing — the audit must contain real changes only.
			beforeValues[key] = redactSettingValue(key, systemSettingsStore.getWithMeta(key).value);
			afterValues.set(key, parsedValue);

			// Saving the definition default drops the override instead of persisting it:
			// a stored default shadows env-based fallbacks (APP_FFMPEG_PATH) and survives resets.
			if (isDefaultSettingValue(SYSTEM_SETTINGS[key].default, parsedValue)) {
				prunedKeys.push(key);
				continue;
			}

			dbEntries.push({ key, value: finalSerialized });
		}

		// Cross-field rules are checked against the resulting effective config and
		// reject the whole batch before anything is persisted or mutated.
		assertCrossFieldSettings(updates, afterValues);

		if (dbEntries.length > 0 || prunedKeys.length > 0) {
			// Persist first: a failed write must not leave the runtime overrides
			// diverged from what is actually stored.
			if (dbEntries.length > 0)
				await systemSettingsRepository.setMany(dbEntries.map((entry) => ({ ...entry, lastModifiedBy: context?.actorUserId ?? null })));
			if (prunedKeys.length > 0) await systemSettingsRepository.deleteMany(prunedKeys);
			for (const [key, value] of afterValues.entries()) {
				if (prunedKeys.includes(key)) continue;

				systemSettingsStore.setParsedRuntimeValue(key, value);
			}

			if (prunedKeys.length > 0) systemSettingsStore.deleteRuntimeValues(prunedKeys);

			await this.finishChange(
				[...afterValues.keys()],
				{
					action: "update",
					resourceType: "system_settings",
					resourceId: "system",
					before: beforeValues,
					// A Map serializes to `{}` — the audit trail must carry real values, with secrets masked.
					after: Object.fromEntries([...afterValues].map(([key, value]) => [key, redactSettingValue(key, value)])),
				},
				"Updated system settings",
				context,
			);
			pluginEventBus.publish("settings.updated", { keys: [...afterValues.keys()] });
		}

		return await this.getAll();
	}

	async resetSettings(keys?: string[], context?: AdminAuditContext): Promise<Record<SettingGroup, SystemSettingItemView[]>> {
		await this.init();

		const keysToReset = keys && keys.length > 0 ? keys.map((key) => toSettingKey(key)) : [...SETTING_KEYS];

		const beforeValues: Record<string, unknown> = {};
		for (const key of keysToReset) {
			const { value, isCustom } = systemSettingsStore.getWithMeta(key);
			if (isCustom) beforeValues[key] = redactSettingValue(key, value);
		}

		if (keysToReset.length > 0) {
			// Persist the reset before dropping runtime overrides — a failed delete
			// must not leave the runtime using defaults the DB still overrides.
			await systemSettingsRepository.deleteMany(keysToReset);
			systemSettingsStore.deleteRuntimeValues(keysToReset);

			await this.finishChange(
				keysToReset,
				{
					action: "delete",
					resourceType: "system_settings",
					resourceId: "reset",
					before: beforeValues,
					after: { resetKeys: keysToReset },
				},
				"Reset system settings to defaults",
				context,
			);
		}

		return await this.getAll();
	}

	/** Audit, log, broadcast and runtime side effects of a settings write. Only runs after persistence. */
	private async finishChange(
		keys: readonly SystemSettingKey[],
		audit: Omit<Parameters<typeof recordAuditSafe>[0], "context">,
		message: string,
		context?: AdminAuditContext,
	): Promise<void> {
		recordAuditSafe({ ...audit, context: { actorUserId: context?.actorUserId, headers: context?.headers } }, this.logger);
		this.logger.info(message, { keys });
		this.broadcastChange(keys, context?.actorUserId);

		await this.applySettingsSideEffects(keys);
	}

	/** Tells the other administrator sessions which settings changed, so their open pages reload them. */
	private broadcastChange(keys: readonly SystemSettingKey[], actorUserId: string | undefined): void {
		realtimeService.broadcastToAdmins("settings:changed", {
			keys: [...keys],
			actorUserId,
			updatedAt: new Date().toISOString(),
		});
	}

	/**
	 * Runtime side effects a settings write requires (watcher re-sync, FFmpeg
	 * reload, log level). Always runs after persistence, so a failed write never
	 * triggers them; the same key rules apply to updates and resets.
	 */
	private async applySettingsSideEffects(keys: readonly SystemSettingKey[]): Promise<void> {
		const effects = requiredSideEffects(keys);

		// Profiles inherit these defaults; any cached response that embeds effective preferences is stale now.
		if (effects.changesProfileDefaults) invalidateResponseBodies();

		// The stored level overrides LOG_LEVEL from here on; the debug file still requires a restart.
		if (effects.changesLogLevel) setLogLevel(serverConfig.logs.level);

		if (effects.changesProviderCacheTtl) providerService.resetCaches();

		// The derived budgets are cached for 1.5 s; a settings write must not leave
		// the old concurrency/timeout values in effect for the rest of that window.
		if (effects.changesCpuMetrics) systemResourcesService.clearMetricsCache();

		if (effects.changesMonitoring) resourceAllocator.rescheduleMonitoring();

		// The monitor latches `system.rescue.enabled` when it arms; a change must
		// arm or disarm it without a restart.
		if (effects.changesRescue) serverRescueService.reschedule();

		if (effects.needsWatcherSync) await libraryWatcherService.syncWatchers();

		if (effects.needsFfmpegReload) await this.reloadFfmpeg();
	}

	private async reloadFfmpeg(): Promise<void> {
		try {
			assertFFMpegAvailable();
			assertFFProbeAvailable();
			await refreshFfmpegCapabilities();
			this.logger.info("Refreshed FFmpeg and FFprobe configurations");
		} catch (error) {
			this.logger.warn("Could not reload FFmpeg / FFprobe capabilities after settings update", { error });
		}
	}
}

/** The side effects a set of changed setting keys requires. */
export interface SettingsSideEffects {
	needsWatcherSync: boolean;
	needsFfmpegReload: boolean;
	changesProfileDefaults: boolean;
	changesLogLevel: boolean;
	changesProviderCacheTtl: boolean;
	changesMonitoring: boolean;
	changesRescue: boolean;
	changesCpuMetrics: boolean;
}

/** Which runtime side effects the changed setting keys require. */
export function requiredSideEffects(keys: readonly SystemSettingKey[]): SettingsSideEffects {
	const effects: SettingsSideEffects = {
		needsWatcherSync: false,
		needsFfmpegReload: false,
		changesProfileDefaults: false,
		changesLogLevel: false,
		changesProviderCacheTtl: false,
		changesMonitoring: false,
		changesRescue: false,
		changesCpuMetrics: false,
	};

	for (const key of keys) {
		// The watcher reads its fallback interval when arming timers, so a change
		// must re-arm them; the same applies to the periodic rescan deadline.
		if (
			key.startsWith("scanning.autoWatcher") ||
			key === "scanning.watcherFallbackIntervalMinutes" ||
			key === "scanning.scheduledScanIntervalHours"
		) {
			effects.needsWatcherSync = true;
		}

		if (key.startsWith("profiles.defaultPreferences.")) effects.changesProfileDefaults = true;

		if (key.startsWith("ffmpeg.") || key === "ffprobe.path") effects.needsFfmpegReload = true;

		if (key === "system.logs.level") effects.changesLogLevel = true;

		if (key === "plugins.providers.detailsCacheTtlMs") effects.changesProviderCacheTtl = true;

		if (key === "system.resources.monitoringIntervalMs" || key === "system.resources.monitoringEnabled") {
			effects.changesMonitoring = true;
		}

		if (key.startsWith("system.rescue.")) effects.changesRescue = true;

		if (key.startsWith("system.resources.")) effects.changesCpuMetrics = true;
	}

	return effects;
}

/** Per-key rules that reject a value before anything is persisted or mutated. */
export async function assertSettingAllowed(key: SystemSettingKey, parsedValue: unknown): Promise<void> {
	// Target definitions are JSON; validate here so a bad document never reaches the replication worker.
	if (key === BACKUP_TARGETS_SETTING_KEY) parseBackupTargets(parsedValue);

	// A route budget override must name tunable buckets with whole numbers, or the limiter would ignore it silently.
	if (key === "network.rateLimit.routeOverrides") {
		const issues = rateLimitOverrideIssues(String(parsedValue));
		if (issues.malformed.length > 0 || issues.untunable.length > 0) {
			throw new DomainError("validation", "Route budget overrides must be name=max pairs for tunable routes", {
				code: "network.rate_limit_override_invalid",
				params: { malformed: issues.malformed.join(", "), untunable: issues.untunable.join(", ") },
			});
		}
	}

	// Enforcement signs out accounts without an authenticator, so it stays off until an administrator has one.
	const requiresTwoFactorAdministrator =
		(key === "auth.enforceTwoFactor" && parsedValue === true) || (key === "auth.twoFactorMode" && parsedValue !== "off");
	if (requiresTwoFactorAdministrator && (await usersRepository.countAdministratorsWithTwoFactor()) === 0) {
		throw new DomainError("validation", "Two-factor enforcement needs at least one administrator with two-factor authentication enabled", {
			code: "auth.two_factor_requires_admin",
		});
	}

	if (key === "notifications.disabledCategories") {
		const invalid = Array.isArray(parsedValue) ? parsedValue.filter((item) => !isKnownNotificationCategory(String(item))) : [];
		if (invalid.length > 0) {
			throw new DomainError("validation", "Unknown notification category", {
				code: "notifications.categories.invalid",
				params: { categories: invalid.map(String).join(",") },
			});
		}
	}
}

export const systemSettingsService = new SystemSettingsService();

/**
 * Cross-field rules the per-setting `parse` (single value + range) cannot express.
 * Only runs when one of the involved keys is part of the update, so a legacy
 * inconsistent DB state does not block unrelated edits.
 */
export function assertCrossFieldSettings(updates: Record<string, unknown>, afterValues: Map<SystemSettingKey, unknown>): void {
	const updatedKeys = new Set(Object.keys(updates).filter((key) => isSystemSettingKey(key)));
	const getEffectiveNumber = (key: SystemSettingKey): number => {
		const updated = afterValues.get(key);
		if (typeof updated === "number") return updated;

		const current = systemSettingsStore.get(key);

		return typeof current === "number" ? current : 0;
	};

	if (updatedKeys.has("system.resources.memoryThresholdPercent") || updatedKeys.has("system.resources.memoryCriticalPercent")) {
		const threshold = getEffectiveNumber("system.resources.memoryThresholdPercent");
		const critical = getEffectiveNumber("system.resources.memoryCriticalPercent");
		if (threshold >= critical) {
			throw new DomainError("validation", "memoryThresholdPercent must be lower than memoryCriticalPercent", {
				code: "settings.memory_threshold_order",
				params: { threshold, critical },
			});
		}
	}

	if (updatedKeys.has("stream.maxSessions") || updatedKeys.has("stream.maxSessionsPerUser")) {
		const maxSessions = getEffectiveNumber("stream.maxSessions");
		const maxSessionsPerUser = getEffectiveNumber("stream.maxSessionsPerUser");
		if (maxSessionsPerUser > maxSessions) {
			throw new DomainError("validation", "maxSessionsPerUser must not exceed maxSessions", {
				code: "settings.max_sessions_order",
				params: { maxSessions, maxSessionsPerUser },
			});
		}
	}

	if (updatedKeys.has("notifications.quietHoursStart") || updatedKeys.has("notifications.quietHoursEnd")) {
		const getEffectiveTime = (key: "notifications.quietHoursStart" | "notifications.quietHoursEnd"): string => {
			const updated = afterValues.get(key);
			if (typeof updated === "string") return updated;

			const current = systemSettingsStore.get(key);

			return typeof current === "string" ? current : "";
		};
		const start = getEffectiveTime("notifications.quietHoursStart");
		const end = getEffectiveTime("notifications.quietHoursEnd");
		if ((start === "") !== (end === "") || start === end) {
			throw new DomainError("validation", "Quiet hours need two different times or no times at all", {
				code: "notifications.quiet_hours_invalid",
				params: { start, end },
			});
		}
	}
}

/** A stale or misspelled key is refused, never dropped: the admin must not see "saved" for a setting that did not change. */
export function toSettingKey(key: string): SystemSettingKey {
	if (!isSystemSettingKey(key)) {
		throw new DomainError("validation", `Unknown setting "${key}"`, { code: "admin.settings.unknown_key", params: { key } });
	}

	return key;
}

function isDefaultSettingValue(defaultValue: unknown, value: unknown): boolean {
	if (Array.isArray(defaultValue) || Array.isArray(value)) {
		return (
			Array.isArray(defaultValue) &&
			Array.isArray(value) &&
			defaultValue.length === value.length &&
			defaultValue.every((item, index) => item === value[index])
		);
	}

	return defaultValue === value;
}
