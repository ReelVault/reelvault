import { afterEach, describe, expect, test } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { providerService } from "@/plugins/capabilities/provider.service";
import { systemSettingsRepository } from "@/repositories/admin/system-settings.repository";
import { parseBackupTargets } from "@/services/admin/database/backup-targets/backup-targets.validator";
import { clearDefaultFacetCache, defaultFacetCache } from "@/services/catalog/metadata/records/facets.cache";
import { libraryWatcherService } from "@/services/libraries/watching/library-watcher.service";
import { getCachedResponseBody, responseCacheKey, setCachedResponseBody } from "@/utils/cache/response-body.cache";
import { currentLogLevel, setLogLevel } from "@/utils/logging/logger.utils";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertSessions, insertUsers, selectAdminAuditLogs, selectSessions } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { buildSettingsChangePlan } from "./settings-change-plan.builder";
import { parseSettingValue, requiredSideEffects, systemSettingsService } from "./system-settings.service";

// Saved settings are read back from the migrated test database. Stubbed: the watcher
// re-sync (filesystem watchers), the provider cache reset and the admin realtime broadcast,
// which are outside the process's own data.
const db = useTestDatabase();
const stubs: Array<{ restore(): void }> = [];

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	systemSettingsStore.clearRuntimeValues();
});

describe("systemSettingsService.updateSettings validation", () => {
	test("refuses to enable two-factor enforcement while no administrator has two-factor enabled", async () => {
		await expect(systemSettingsService.updateSettings({ "auth.enforceTwoFactor": true })).rejects.toMatchObject({
			code: "auth.two_factor_requires_admin",
		});

		expect(await systemSettingsRepository.list()).toEqual([]);
		expect(systemSettingsStore.get("auth.enforceTwoFactor")).toBe(false);
	});

	test("refuses a non-string value for a string setting instead of storing its coercion", () => {
		expect(() => parseSettingValue("system.announcement", { nested: true })).toThrow(
			expect.objectContaining({ category: "validation", code: "admin.settings.invalid_value" }),
		);
	});

	test("refuses a filesystem root or relative path for a configurable data directory", async () => {
		await expect(systemSettingsService.updateSettings({ "paths.transcodes": "/" })).rejects.toMatchObject({
			code: "admin.settings.invalid_value",
			params: { key: "paths.transcodes" },
		});
		await expect(systemSettingsService.updateSettings({ "paths.downloads": "relative/downloads" })).rejects.toMatchObject({
			code: "admin.settings.invalid_value",
			params: { key: "paths.downloads" },
		});

		expect(await systemSettingsRepository.list()).toEqual([]);
	});
});

describe("systemSettingsService two-factor mode validation", () => {
	test("refuses the admins and all modes while no administrator has two-factor enabled", async () => {
		await expect(systemSettingsService.updateSettings({ "auth.twoFactorMode": "admins" })).rejects.toMatchObject({
			category: "validation",
			code: "auth.two_factor_requires_admin",
		});
		await expect(systemSettingsService.updateSettings({ "auth.twoFactorMode": "all" })).rejects.toMatchObject({
			category: "validation",
			code: "auth.two_factor_requires_admin",
		});

		expect(await systemSettingsRepository.list()).toEqual([]);
		expect(systemSettingsStore.get("auth.twoFactorMode")).toBe("off");
	});

	test("accepts off while no administrator has two-factor enabled", async () => {
		await systemSettingsService.updateSettings({ "auth.twoFactorMode": "off" });

		expect(await systemSettingsRepository.list()).toEqual([]);
		expect(systemSettingsStore.get("auth.twoFactorMode")).toBe("off");
	});

	test("accepts the admins mode once an administrator has two-factor enabled", async () => {
		await insertUsers(db.client(), {
			id: "admin-1",
			name: "Admin",
			email: "admin@example.com",
			emailVerified: true,
			role: "admin",
			twoFactorEnabled: true,
		});

		await systemSettingsService.updateSettings({ "auth.twoFactorMode": "admins" });

		expect(await systemSettingsRepository.list()).toEqual([expect.objectContaining({ key: "auth.twoFactorMode", value: "admins" })]);
		expect(systemSettingsStore.get("auth.twoFactorMode")).toBe("admins");
	});

	test("enabling enforcement revokes sessions of accounts that no longer meet the policy", async () => {
		await insertUsers(db.client(), [
			{
				id: "admin-enrolled",
				name: "Enrolled",
				email: "enrolled@example.com",
				emailVerified: true,
				role: "admin",
				twoFactorEnabled: true,
			},
			{
				id: "admin-plain",
				name: "Plain admin",
				email: "plain-admin@example.com",
				emailVerified: true,
				role: "admin",
				twoFactorEnabled: false,
			},
			{ id: "member-plain", name: "Plain member", email: "plain-member@example.com", emailVerified: true, twoFactorEnabled: false },
		]);
		const expiresAt = new Date("2027-01-01T00:00:00Z");
		await insertSessions(db.client(), [
			{ id: "session-admin-enrolled", userId: "admin-enrolled", token: "token-enrolled", expiresAt },
			{ id: "session-admin-plain", userId: "admin-plain", token: "token-admin-plain", expiresAt },
			{ id: "session-member-plain", userId: "member-plain", token: "token-member-plain", expiresAt },
		]);

		const headers = new Headers({
			"x-reelvault-client-ip": "198.51.100.30",
			"x-request-id": "req-settings-2fa",
			"user-agent": "settings-audit-test",
		});
		await systemSettingsService.updateSettings({ "auth.twoFactorMode": "admins" }, { actorUserId: "admin-enrolled", headers });

		expect((await selectSessions(db.client())).map((session) => session.id).toSorted()).toEqual([
			"session-admin-enrolled",
			"session-member-plain",
		]);
		await waitFor(async () => (await selectAdminAuditLogs(db.client())).some((row) => row.resourceType === "auth.session_revocation"));
		const revocation = (await selectAdminAuditLogs(db.client())).find((row) => row.resourceType === "auth.session_revocation");
		expect(revocation).toMatchObject({
			resourceId: "admin-plain",
			actorUserId: "admin-enrolled",
			requestId: "req-settings-2fa",
			ipAddress: "198.51.100.30",
			userAgent: "settings-audit-test",
		});
		expect(JSON.parse(revocation?.afterJson ?? "{}")).toEqual({
			outcome: "revoked",
			reason: "all_sessions",
			sessionCount: 1,
		});
	});
});

describe("systemSettingsService new-content window", () => {
	test("disables the badges with zero and exposes the saved value in the grouped settings", async () => {
		const grouped = await systemSettingsService.updateSettings({ "catalog.newContentWindowDays": 0 });

		expect(systemSettingsStore.get("catalog.newContentWindowDays")).toBe(0);
		expect(grouped.system.find((item) => item.key === "catalog.newContentWindowDays")).toMatchObject({
			value: 0,
			default: 14,
			unit: "days",
			isCustom: true,
		});
	});

	test("refuses a negative window instead of storing it", async () => {
		await expect(systemSettingsService.updateSettings({ "catalog.newContentWindowDays": -1 })).rejects.toMatchObject({
			category: "validation",
			code: "admin.settings.invalid_value",
			params: { key: "catalog.newContentWindowDays", min: 0, max: 365 },
		});

		expect(await systemSettingsRepository.list()).toEqual([]);
		expect(systemSettingsStore.get("catalog.newContentWindowDays")).toBe(14);
	});
});

describe("systemSettingsService scan mode", () => {
	test("refuses an unknown scan mode instead of storing it", async () => {
		await expect(systemSettingsService.updateSettings({ "scanning.scanMode": "rapid" })).rejects.toMatchObject({
			category: "validation",
			code: "admin.settings.invalid_value",
			params: { key: "scanning.scanMode" },
		});

		expect(await systemSettingsRepository.list()).toEqual([]);
		expect(systemSettingsStore.get("scanning.scanMode")).toBe("full");
	});
});

describe("systemSettingsService allowed origins validation", () => {
	test("refuses an unusable origin entry instead of storing a silent no-op", async () => {
		await expect(
			systemSettingsService.updateSettings({ "network.allowedOrigins": ["https://ok.example", "http://exa mple.com"] }),
		).rejects.toMatchObject({
			category: "validation",
			code: "admin.settings.invalid_value",
			params: { key: "network.allowedOrigins" },
		});

		expect(await systemSettingsRepository.list()).toEqual([]);
		expect(systemSettingsStore.get("network.allowedOrigins")).toEqual([]);
	});

	test("refuses a bare wildcard origin", async () => {
		await expect(systemSettingsService.updateSettings({ "network.allowedOrigins": ["*"] })).rejects.toMatchObject({
			category: "validation",
			code: "admin.settings.invalid_value",
			params: { key: "network.allowedOrigins" },
		});
	});
});

describe("systemSettingsService notification validation", () => {
	test("refuses an unknown category in the server-wide opt-out list", async () => {
		await expect(systemSettingsService.updateSettings({ "notifications.disabledCategories": ["library", "misc"] })).rejects.toMatchObject({
			category: "validation",
			code: "notifications.categories.invalid",
			params: { categories: "misc" },
		});

		expect(await systemSettingsRepository.list()).toEqual([]);
	});

	test("refuses quiet hours with only one boundary or an empty window", async () => {
		await expect(systemSettingsService.updateSettings({ "notifications.quietHoursStart": "22:00" })).rejects.toMatchObject({
			code: "notifications.quiet_hours_invalid",
		});
		await expect(
			systemSettingsService.updateSettings({ "notifications.quietHoursStart": "22:00", "notifications.quietHoursEnd": "22:00" }),
		).rejects.toMatchObject({ code: "notifications.quiet_hours_invalid" });

		expect(await systemSettingsRepository.list()).toEqual([]);
	});

	test("saves a nested category list exactly as sent", async () => {
		await systemSettingsService.updateSettings({ "notifications.disabledCategories": ["library", "system"] });

		expect(systemSettingsStore.get("notifications.disabledCategories")).toEqual(["library", "system"]);
	});

	test("refuses a malformed time of day", async () => {
		await expect(
			systemSettingsService.updateSettings({ "notifications.quietHoursStart": "25:00", "notifications.quietHoursEnd": "06:00" }),
		).rejects.toMatchObject({ code: "admin.settings.invalid_value", params: { key: "notifications.quietHoursStart" } });
	});
});

describe("systemSettingsService log level", () => {
	test("a stored log level applies to the running logger without a restart", async () => {
		const previous = currentLogLevel();
		try {
			await systemSettingsService.updateSettings({ "system.logs.level": "warn" });

			expect(currentLogLevel()).toBe("warn");
		} finally {
			setLogLevel(previous);
		}
	});
});

describe("systemSettingsService profile defaults", () => {
	const profileListKey = responseCacheKey({ pathWithQuery: "/v1/profiles?limit=20", cookie: "c", profileId: "p", auth: "", apiKey: "" });

	function seedProfileList(): void {
		setCachedResponseBody(profileListKey, {
			etag: "e",
			body: new TextEncoder().encode("{}"),
			bodyByteLength: 2,
			expiresAt: Date.now() + 60_000,
			encoded: new Map(),
		});
	}

	test("saving a profile default flushes cached API responses", async () => {
		seedProfileList();

		await systemSettingsService.updateSettings({ "profiles.defaultPreferences.resumeRewindSeconds": 5 });

		expect(getCachedResponseBody(profileListKey)).toBeUndefined();
	});
});

describe("systemSettingsService provider cache TTL", () => {
	test("rebuilds the provider result caches when their TTL changes", async () => {
		const reset = stubMethod(providerService, "resetCaches", () => undefined);
		stubs.push(reset);

		await systemSettingsService.updateSettings({ "plugins.providers.detailsCacheTtlMs": 60_000 });

		expect(reset.calls.length).toBe(1);
	});
});

describe("systemSettingsService field-level feedback", () => {
	test("an unknown key refuses the whole batch, so the valid key in it is not saved either", async () => {
		await expect(systemSettingsService.updateSettings({ "stream.maxSessions": 4, "stream.doesNotExist": true })).rejects.toMatchObject({
			code: "admin.settings.unknown_key",
			params: { key: "stream.doesNotExist" },
		});

		expect(await systemSettingsRepository.list()).toEqual([]);
		expect(systemSettingsStore.get("stream.maxSessions")).toBe(5);
	});
});

describe("systemSettingsService default pruning", () => {
	test("saving the definition default drops the stored override instead of persisting the default", async () => {
		await systemSettingsService.updateSettings({ "stream.maxSessions": 8 });
		expect(await systemSettingsRepository.list()).toEqual([expect.objectContaining({ key: "stream.maxSessions", value: "8" })]);

		await systemSettingsService.updateSettings({ "stream.maxSessions": 5 });

		expect(await systemSettingsRepository.list()).toEqual([]);
		expect(systemSettingsStore.getWithMeta("stream.maxSessions").isCustom).toBe(false);
	});
});

describe("systemSettingsService reset", () => {
	test("refuses a reset that names an unknown key and resets none of the listed settings", async () => {
		await systemSettingsService.updateSettings({ "stream.maxSessions": 8 });

		await expect(systemSettingsService.resetSettings(["stream.maxSessions", "stream.typo"])).rejects.toMatchObject({
			category: "validation",
			code: "admin.settings.unknown_key",
		});
		expect(systemSettingsStore.getWithMeta("stream.maxSessions")).toMatchObject({ value: 8, isCustom: true });
	});
});

describe("systemSettingsService watcher side effects", () => {
	test("calls the library watcher sync once when the fallback interval changes", async () => {
		const syncWatchers = stubMethod(libraryWatcherService, "syncWatchers", () => Promise.resolve());
		stubs.push(syncWatchers);

		await systemSettingsService.updateSettings({ "scanning.watcherFallbackIntervalMinutes": 45 });

		expect(syncWatchers.calls.length).toBe(1);
	});
});

describe("systemSettingsService audit trail", () => {
	test("the update entry carries the resulting values, not an empty object", async () => {
		await systemSettingsService.updateSettings({ "stream.maxSessions": 8 });
		// recordAuditSafe detaches its write — one macrotask flushes the microtask chain.
		await Bun.sleep(0);

		const [entry] = await selectAdminAuditLogs(db.client());
		expect(entry).toMatchObject({ action: "update", resourceType: "system_settings" });
		expect(JSON.parse(entry?.afterJson ?? "null")).toEqual({ "stream.maxSessions": 8 });
	});
});

describe("systemSettingsService export and import", () => {
	test("import applies the listed settings through the update validation", async () => {
		await systemSettingsService.importSettings({
			format: "reelvault.settings",
			formatVersion: 1,
			settings: { "stream.maxSessions": 8 },
		});

		expect(await systemSettingsRepository.list()).toEqual([expect.objectContaining({ key: "stream.maxSessions", value: "8" })]);
		expect(systemSettingsStore.get("stream.maxSessions")).toBe(8);
	});

	test("import refuses the whole file when one key is unknown", async () => {
		await expect(
			systemSettingsService.importSettings({
				format: "reelvault.settings",
				formatVersion: 1,
				settings: { "stream.maxSessions": 8, "stream.doesNotExist": 1 },
			}),
		).rejects.toMatchObject({ code: "admin.settings.unknown_key" });

		expect(await systemSettingsRepository.list()).toEqual([]);
	});

	test("export includes retention settings and import applies their values", async () => {
		const exported = await systemSettingsService.exportSettings();
		expect(exported.settings).toMatchObject({
			"system.database.notificationRetentionDays": 180,
			"system.database.updateHistoryRetentionDays": 180,
		});

		await systemSettingsService.importSettings({
			format: "reelvault.settings",
			formatVersion: 1,
			settings: {
				"system.database.notificationRetentionDays": 30,
				"system.database.updateHistoryRetentionDays": 45,
			},
		});

		expect(systemSettingsStore.get("system.database.notificationRetentionDays")).toBe(30);
		expect(systemSettingsStore.get("system.database.updateHistoryRetentionDays")).toBe(45);
	});
});

describe("systemSettingsService secret redaction", () => {
	// The stored form is the encrypted payload the webhook service writes, never the plaintext.
	const CIPHERTEXT = "v1.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA";

	test("publishes the webhook signing secret as a marker while the stored row keeps the ciphertext", async () => {
		const grouped = await systemSettingsService.updateSettings({ "notifications.webhookSecretEncrypted": CIPHERTEXT });

		expect(grouped.system.find((item) => item.key === "notifications.webhookSecretEncrypted")).toMatchObject({
			value: "[REDACTED]",
			isCustom: true,
		});
		expect(await systemSettingsRepository.list()).toEqual([
			expect.objectContaining({ key: "notifications.webhookSecretEncrypted", value: CIPHERTEXT }),
		]);
	});

	test("exports the webhook signing secret as a marker", async () => {
		await systemSettingsService.updateSettings({ "notifications.webhookSecretEncrypted": CIPHERTEXT });

		const exported = await systemSettingsService.exportSettings();

		expect(exported.settings["notifications.webhookSecretEncrypted"]).toBe("[REDACTED]");
	});

	test("importing an exported settings document keeps the stored S3 backup target secret", async () => {
		const target = {
			id: "offsite-s3",
			type: "s3",
			enabled: true,
			retentionCount: 7,
			endpoint: "https://s3.example.com",
			bucket: "reelvault",
			region: "eu-central-1",
			accessKeyId: "public-key",
			secretAccessKey: "super-secret-key",
			prefix: "",
			pathStyle: true,
		};
		await systemSettingsService.updateSettings({ "system.database.backupTargets": JSON.stringify([target]) });
		const exported = await systemSettingsService.exportSettings();
		const exportedTargets = JSON.parse(exported.settings["system.database.backupTargets"] as string) as Array<{ secretAccessKey: string }>;
		expect(exportedTargets[0]?.secretAccessKey).toBe("***");

		await systemSettingsService.importSettings({
			format: "reelvault.settings",
			formatVersion: 1,
			settings: { "system.database.backupTargets": exported.settings["system.database.backupTargets"] },
		});

		const row = (await systemSettingsRepository.list()).find((item) => item.key === "system.database.backupTargets");
		expect(parseBackupTargets(row?.value ?? "[]")[0]).toMatchObject({ id: "offsite-s3", secretAccessKey: "super-secret-key" });
	});

	test("importing a redacted secret marker keeps the stored webhook secret", async () => {
		await systemSettingsService.updateSettings({ "notifications.webhookSecretEncrypted": CIPHERTEXT });

		await systemSettingsService.importSettings({
			format: "reelvault.settings",
			formatVersion: 1,
			settings: { "notifications.webhookSecretEncrypted": "[REDACTED]" },
		});

		const row = (await systemSettingsRepository.list()).find((item) => item.key === "notifications.webhookSecretEncrypted");
		expect(row?.value).toBe(CIPHERTEXT);
		expect(systemSettingsStore.get("notifications.webhookSecretEncrypted")).toBe(CIPHERTEXT);
	});

	test("previews a redacted secret marker as kept, not as a change", async () => {
		await systemSettingsService.updateSettings({ "notifications.webhookSecretEncrypted": CIPHERTEXT });

		const plan = await buildSettingsChangePlan({
			kind: "import",
			settings: { "notifications.webhookSecretEncrypted": "[REDACTED]" },
		});

		expect(plan.items).toEqual([expect.objectContaining({ key: "notifications.webhookSecretEncrypted", status: "secret-redacted" })]);
		expect(plan.changed).toBe(0);
	});
});

describe("systemSettingsService webhook URL redaction", () => {
	const realUrl = "https://hooks.example.com/services/T000/secret";

	test("exports the webhook URL redacted and importing it back keeps the stored URL", async () => {
		await systemSettingsService.updateSettings({ "notifications.webhookUrl": realUrl });
		const exported = await systemSettingsService.exportSettings();

		expect(exported.settings["notifications.webhookUrl"]).toBe("https://hooks.example.com/[REDACTED]");
		const plan = await buildSettingsChangePlan({
			kind: "import",
			settings: { "notifications.webhookUrl": exported.settings["notifications.webhookUrl"] },
		});
		expect(plan.items).toEqual([expect.objectContaining({ key: "notifications.webhookUrl", status: "secret-redacted" })]);
		expect(plan.changed).toBe(0);

		await systemSettingsService.importSettings({
			format: "reelvault.settings",
			formatVersion: 1,
			settings: { "notifications.webhookUrl": exported.settings["notifications.webhookUrl"] },
		});

		const row = (await systemSettingsRepository.list()).find((item) => item.key === "notifications.webhookUrl");
		expect(row?.value).toBe(realUrl);
		expect(systemSettingsStore.get("notifications.webhookUrl")).toBe(realUrl);
	});

	test("writing back a redacted webhook URL view keeps the stored URL while a new real URL replaces it", async () => {
		const newUrl = "https://hooks.example.com/services/T111/new-secret";
		await systemSettingsService.updateSettings({ "notifications.webhookUrl": realUrl });

		const echoed = await systemSettingsService.updateSettings({ "notifications.webhookUrl": "https://hooks.example.com/[REDACTED]" });
		let row = (await systemSettingsRepository.list()).find((item) => item.key === "notifications.webhookUrl");
		expect(echoed.system.find((item) => item.key === "notifications.webhookUrl")).toMatchObject({
			value: "https://hooks.example.com/[REDACTED]",
		});
		expect(row?.value).toBe(realUrl);

		const updated = await systemSettingsService.updateSettings({ "notifications.webhookUrl": newUrl });
		row = (await systemSettingsRepository.list()).find((item) => item.key === "notifications.webhookUrl");
		expect(updated.system.find((item) => item.key === "notifications.webhookUrl")).toMatchObject({
			value: "https://hooks.example.com/[REDACTED]",
		});
		expect(row?.value).toBe(newUrl);
	});

	test("refuses a redacted webhook URL marker that does not match the stored URL", async () => {
		await systemSettingsService.updateSettings({ "notifications.webhookUrl": realUrl });

		await expect(
			systemSettingsService.updateSettings({ "notifications.webhookUrl": "https://other.example.org/[REDACTED]" }),
		).rejects.toMatchObject({ category: "validation", code: "admin.settings.invalid_value" });
		const row = (await systemSettingsRepository.list()).find((item) => item.key === "notifications.webhookUrl");
		expect(row?.value).toBe(realUrl);
	});

	test("the audit trail keeps the webhook URL path redacted before and after", async () => {
		await systemSettingsService.updateSettings({ "notifications.webhookUrl": realUrl });
		await Bun.sleep(0);
		await systemSettingsService.updateSettings({ "notifications.webhookUrl": "https://hooks.example.com/services/T111/new-secret" });
		await Bun.sleep(0);

		const entries = await selectAdminAuditLogs(db.client());
		expect(entries).toHaveLength(2);
		expect(JSON.parse(entries[0]?.afterJson ?? "null")).toEqual({ "notifications.webhookUrl": "https://hooks.example.com/[REDACTED]" });
		expect(JSON.parse(entries[1]?.beforeJson ?? "null")).toEqual({ "notifications.webhookUrl": "https://hooks.example.com/[REDACTED]" });
		expect(JSON.parse(entries[1]?.afterJson ?? "null")).toEqual({ "notifications.webhookUrl": "https://hooks.example.com/[REDACTED]" });
	});
});

describe("systemSettingsService change tracking", () => {
	test("saving records the administrator on each value and tells the other admin sessions which keys changed", async () => {
		const broadcast = stubMethod(realtimeService, "broadcastToAdmins", () => undefined);
		stubs.push(broadcast);

		await systemSettingsService.updateSettings({ "stream.maxSessions": 8 }, { actorUserId: "admin-1" });

		expect(await systemSettingsRepository.list()).toEqual([
			expect.objectContaining({ key: "stream.maxSessions", lastModifiedBy: "admin-1" }),
		]);
		expect(broadcast.calls).toEqual([
			["settings:changed", { keys: ["stream.maxSessions"], actorUserId: "admin-1", updatedAt: expect.any(String) }],
		]);
	});
});

describe("systemSettingsService declared side effects", () => {
	test("derives the required effects from the changed keys' declarations", () => {
		expect(requiredSideEffects(["scanning.autoWatcherEnabled"])).toEqual({
			services: ["watcherSync"],
			invalidate: [],
			restartRequired: false,
		});
		expect(requiredSideEffects(["ffmpeg.path", "ffprobe.path"])).toEqual({
			services: ["ffmpegReload"],
			invalidate: [],
			restartRequired: false,
		});
		expect(requiredSideEffects(["catalog.newContentWindowDays"])).toEqual({
			services: [],
			invalidate: ["facets", "filterOptions", "responseBodies"],
			restartRequired: false,
		});
		expect(requiredSideEffects(["system.resources.monitoringIntervalMs"])).toEqual({
			services: ["monitoring", "cpuMetrics"],
			invalidate: [],
			restartRequired: false,
		});
		expect(requiredSideEffects(["stream.hlsSegmentDurationSeconds"])).toEqual({ services: [], invalidate: [], restartRequired: true });
	});

	test("a new-content window write drops cached facets and cached responses", async () => {
		const key = responseCacheKey({ pathWithQuery: "/v1/metadata?limit=20", cookie: "c", profileId: "p", auth: "", apiKey: "" });
		setCachedResponseBody(key, {
			etag: "e",
			body: new TextEncoder().encode("{}"),
			bodyByteLength: 2,
			expiresAt: Date.now() + 60_000,
			encoded: new Map(),
		});
		defaultFacetCache.set("probe-key", {});

		try {
			await systemSettingsService.updateSettings({ "catalog.newContentWindowDays": 30 });

			expect(getCachedResponseBody(key)).toBeUndefined();
			expect(defaultFacetCache.get("probe-key")).toBeNull();
		} finally {
			clearDefaultFacetCache();
		}
	});

	test("a completion-threshold write drops cached responses that embed smart-play state", async () => {
		const key = responseCacheKey({ pathWithQuery: "/v1/metadata/m1?include=smartPlay", cookie: "c", profileId: "p", auth: "", apiKey: "" });
		setCachedResponseBody(key, {
			etag: "e",
			body: new TextEncoder().encode("{}"),
			bodyByteLength: 2,
			expiresAt: Date.now() + 60_000,
			encoded: new Map(),
		});

		await systemSettingsService.updateSettings({ "playback.completionThreshold": 0.5 });

		expect(getCachedResponseBody(key)).toBeUndefined();
	});
});

describe("systemSettingsService backup upload policy", () => {
	test("backup upload stays off by default and is exposed as an editable boolean setting", async () => {
		const grouped = await systemSettingsService.getAll();
		const item = grouped.system.find((entry) => entry.key === "system.database.backupUploadEnabled");

		expect(item).toMatchObject({
			key: "system.database.backupUploadEnabled",
			group: "system",
			type: "boolean",
			value: false,
			default: false,
			isCustom: false,
		});
	});
});
