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
import type { SettingCacheDomain, SettingDefinition, SettingGroup, SettingServiceAction } from "@/config/system-settings.types";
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
	REDACTED_SETTING_VALUE,
	redactSettingValue,
	restoreRedactedBackupTargetSecrets,
	sealBackupTargetSecrets,
} from "@/services/admin/database/backup-targets/backup-targets.validator";
import { enforceTwoFactorOnExistingSessions } from "@/services/auth/two-factor/two-factor-enforcement.service";
import { markCatalogFilterValuesStale } from "@/services/catalog/catalog-filter-options.cache";
import { clearDefaultFacetCache } from "@/services/catalog/metadata/records/facets.cache";
import { activeLibraryRootPaths } from "@/services/libraries/libraries.utils";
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
import { isRedactedUrlMarker } from "@/utils/logging/sanitize.utils";
import { isRecord } from "@/utils/types/type.utils";

import { recordSettingsResetNotice } from "./settings-reset-notice.service";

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
	// A string setting takes a string. Coercing an object would store "[object Object]" as a
	// path or a command; arrays are only meaningful where the definition is a string array.
	if (def.type === "string" && typeof rawValue !== "string") throw invalidSettingValue(key, def);

	const parsedValue = def.validate(serializeSettingValue(rawValue));
	if (parsedValue === null) throw invalidSettingValue(key, def);

	return parsedValue;
}

/**
 * Whether a settings write submits the redacted view of the stored value again
 * (settings form or export -> import). Such a write keeps the stored value; a
 * redacted URL marker that does not match the stored URL is refused.
 */
function keepsStoredRedactedSetting(key: SystemSettingKey, rawValue: unknown, storedValue: unknown): boolean {
	const definition = SYSTEM_SETTINGS[key];
	if (definition.redaction === "secret" && rawValue === REDACTED_SETTING_VALUE) return true;
	if (definition.redaction === "url" && typeof rawValue === "string" && isRedactedUrlMarker(rawValue)) {
		if (rawValue === redactSettingValue(key, storedValue)) return true;
		throw invalidSettingValue(key, definition);
	}

	return definition.redaction !== undefined && rawValue === redactSettingValue(key, storedValue);
}

function invalidSettingValue(key: SystemSettingKey, def: SettingDefinition): DomainError {
	return new DomainError("validation", `Invalid value for setting "${key}"`, {
		code: "admin.settings.invalid_value",
		params: { key, ...(def.min === undefined ? {} : { min: def.min }), ...(def.max === undefined ? {} : { max: def.max }) },
	});
}

export class SystemSettingsService {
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
			const resetKeys = this.populateCache(rows);
			if (resetKeys.length > 0) await recordSettingsResetNotice(resetKeys);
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

	/** Loads stored rows into the runtime store and returns the keys that fell back to defaults (unknown or type-changed). */
	private populateCache(rows: SystemSettingRow[]): string[] {
		systemSettingsStore.clearRuntimeValues();
		const resetKeys: string[] = [];
		for (const row of rows) {
			if (!isSystemSettingKey(row.key)) {
				resetKeys.push(row.key);
				continue;
			}

			const definition = SYSTEM_SETTINGS[row.key];
			const parsed = definition.parse(row.value);
			const strict = definition.validate(row.value);
			// Stored string arrays keep every readable legacy entry (unusable items are filtered where used);
			// they only count as reset when parsing actually fell back to the default array.
			const reset = definition.type === "string_array" ? strict === null && Bun.deepEquals(parsed, definition.default) : strict === null;
			if (reset) {
				this.logger.warn("Failed to parse setting value, using default", { key: row.key });
				resetKeys.push(row.key);
				continue;
			}
			systemSettingsStore.setParsedRuntimeValue(row.key, parsed);
		}

		return resetKeys;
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
		let effectiveValue = rawValue;
		if (key === BACKUP_TARGETS_SETTING_KEY) {
			const current = systemSettingsStore.get(BACKUP_TARGETS_SETTING_KEY);
			effectiveValue = restoreRedactedBackupTargetSecrets(serializeSettingValue(rawValue), current);
		}
		const parsedValue = parseSettingValue(key, effectiveValue);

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
			const storedValue = systemSettingsStore.getWithMeta(key).value;
			// A redacted export marker is not a secret: importing an export back keeps the stored value.
			if (keepsStoredRedactedSetting(key, rawValue, storedValue)) continue;
			const { parsedValue, finalSerialized } = this.parseAndSerialize(key, rawValue);
			await assertSettingAllowed(key, parsedValue);

			// Record "before" only after successful parsing — the audit must contain real changes only.
			beforeValues[key] = redactSettingValue(key, storedValue);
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
		recordAuditSafe(
			{
				...audit,
				context: { actorUserId: context?.actorUserId, requestId: context?.requestId, headers: context?.headers },
			},
			this.logger,
		);
		this.logger.info(message, { keys });
		this.broadcastChange(keys, context?.actorUserId);

		await this.applySettingsSideEffects(keys, context);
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
	 * Runtime side effects a settings write requires, derived from each changed
	 * key's declared `onChange` effect. Always runs after persistence, so a
	 * failed write never triggers them; the same declarations apply to updates
	 * and resets.
	 */
	private async applySettingsSideEffects(keys: readonly SystemSettingKey[], context?: AdminAuditContext): Promise<void> {
		const effects = requiredSideEffects(keys);
		const invalidate = new Set(effects.invalidate);
		const services = new Set(effects.services);

		// Profiles inherit their defaults, and cached catalog/smart-play reads embed
		// settings like the new-content window: a declared flush drops them now.
		if (invalidate.has("responseBodies")) invalidateResponseBodies();
		if (invalidate.has("facets")) clearDefaultFacetCache();
		if (invalidate.has("filterOptions")) markCatalogFilterValuesStale();

		// The stored level overrides LOG_LEVEL from here on; the debug file still requires a restart.
		if (services.has("logLevel")) setLogLevel(serverConfig.logs.level);

		if (invalidate.has("providerDetails")) providerService.resetCaches();

		// The derived budgets are cached for 1.5 s; a settings write must not leave
		// the old concurrency/timeout values in effect for the rest of that window.
		if (services.has("cpuMetrics")) systemResourcesService.clearMetricsCache();

		if (services.has("monitoring")) resourceAllocator.rescheduleMonitoring();

		// The monitor latches `system.rescue.enabled` when it arms; a change must
		// arm or disarm it without a restart.
		if (services.has("rescue")) serverRescueService.reschedule();

		if (services.has("watcherSync")) await libraryWatcherService.syncWatchers();

		if (services.has("ffmpegReload")) await this.reloadFfmpeg();

		if (services.has("twoFactorEnforcement")) await enforceTwoFactorOnExistingSessions(context);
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

/** The side effects a set of changed setting keys requires, derived from their declarations. */
export interface SettingsSideEffects {
	/** Service actions to run (watcher re-sync, FFmpeg reload, log level, ...), in first-declared order. */
	services: SettingServiceAction[];
	/** Cache domains to flush, in first-declared order. */
	invalidate: SettingCacheDomain[];
	/** At least one changed key is restart-required; its new value applies after a restart. */
	restartRequired: boolean;
}

/** Which runtime side effects the changed setting keys require, from each definition's `onChange`. */
export function requiredSideEffects(keys: readonly SystemSettingKey[]): SettingsSideEffects {
	const services: SettingServiceAction[] = [];
	const invalidate: SettingCacheDomain[] = [];
	let restartRequired = false;

	for (const key of keys) {
		const onChange = SYSTEM_SETTINGS[key].onChange;
		if (onChange.class === "restart") restartRequired = true;
		for (const action of onChange.services ?? []) {
			if (!services.includes(action)) services.push(action);
		}
		for (const domain of onChange.invalidate ?? []) {
			if (!invalidate.includes(domain)) invalidate.push(domain);
		}
	}

	return { services, invalidate, restartRequired };
}

/** Per-key rules that reject a value before anything is persisted or mutated. */
export async function assertSettingAllowed(key: SystemSettingKey, parsedValue: unknown): Promise<void> {
	// Target definitions are JSON; validate here so a bad document never reaches the replication worker.
	if (key === BACKUP_TARGETS_SETTING_KEY) parseBackupTargets(parsedValue, serverConfig.paths.backups, await activeLibraryRootPaths());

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
