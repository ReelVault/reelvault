import type { SettingsChangePlan, SettingsChangePlanItem } from "@reelvault/sdk/common";

import { SETTING_KEYS, SYSTEM_SETTINGS } from "@/config/system-settings.definitions";
import { systemSettingsStore } from "@/config/system-settings.store";
import { REDACTED_SETTING_VALUE, redactSettingValue } from "@/services/admin/database/backup-targets/backup-targets.validator";
import { isRedactedUrlMarker } from "@/utils/logging/sanitize.utils";

import {
	assertCrossFieldSettings,
	assertSettingAllowed,
	parseSettingValue,
	requiredSideEffects,
	type SettingsSideEffects,
	systemSettingsService,
	toSettingKey,
} from "./system-settings.service";

export interface SettingsChangePlanInput {
	readonly kind: "import" | "reset";
	readonly settings?: Record<string, unknown>;
	readonly keys?: string[];
}

type SettingKey = (typeof SETTING_KEYS)[number];

const SETTING_KEY_SET = new Set<string>(SETTING_KEYS);

function isSettingKey(value: string): value is SettingKey {
	return SETTING_KEY_SET.has(value);
}

function errorCode(error: unknown, fallback: string): string {
	if (error !== null && typeof error === "object" && "code" in error && typeof error.code === "string") return error.code;

	return fallback;
}

function effectNames(effects: SettingsSideEffects): string[] {
	return [
		...effects.services,
		...effects.invalidate.map((domain) => `invalidate:${domain}`),
		...(effects.restartRequired ? ["restartRequired"] : []),
	];
}

async function parseProposedValue(key: SettingKey, target: unknown): Promise<{ ok: true; value: unknown } | { ok: false; code: string }> {
	try {
		const parsed = parseSettingValue(key, target);
		await assertSettingAllowed(key, parsed);

		return { ok: true, value: parsed };
	} catch (error) {
		return { ok: false, code: errorCode(error, "admin.settings.invalid_value") };
	}
}

function itemStatus(kind: SettingsChangePlanInput["kind"], before: unknown, after: unknown): SettingsChangePlanItem["status"] {
	if (kind === "reset") return "reset";
	if (JSON.stringify(before) === JSON.stringify(after)) return "unchanged";

	return "changed";
}

async function planOneKey(
	rawKey: string,
	input: SettingsChangePlanInput,
	proposed: Map<string, unknown>,
): Promise<{ item: SettingsChangePlanItem; afterValue: unknown }> {
	let key: SettingKey;
	try {
		key = toSettingKey(rawKey);
	} catch {
		return {
			item: { key: rawKey, group: "system", before: null, after: null, status: "invalid", reason: "admin.settings.unknown_key" },
			afterValue: null,
		};
	}

	const def = SYSTEM_SETTINGS[key];
	const { value, isCustom } = systemSettingsStore.getWithMeta(key);
	const before = redactSettingValue(key, value);
	const target = input.kind === "reset" ? def.default : proposed.get(rawKey);
	const after = redactSettingValue(key, target);

	if (input.kind === "reset" && !isCustom) {
		return { item: { key, group: def.group, before, after, status: "unchanged" }, afterValue: value };
	}
	// An export publishes a marker for a secret, never the value. Importing it back must
	// keep the stored secret instead of writing the marker over it.
	if (def.redaction === "secret" && target === REDACTED_SETTING_VALUE) {
		return {
			item: {
				key,
				group: def.group,
				before,
				after,
				status: "secret-redacted",
				reason: "admin.settings.secret_redacted",
			},
			afterValue: value,
		};
	}
	if (def.redaction === "url" && typeof target === "string" && isRedactedUrlMarker(target)) {
		if (target === before) {
			return {
				item: {
					key,
					group: def.group,
					before,
					after,
					status: "secret-redacted",
					reason: "admin.settings.secret_redacted",
				},
				afterValue: value,
			};
		}

		return {
			item: { key, group: def.group, before, after, status: "invalid", reason: "notifications.webhook_url_invalid" },
			afterValue: value,
		};
	}
	if (after === "***" && before !== "***") {
		return {
			item: {
				key,
				group: def.group,
				before,
				after,
				status: "secret-redacted",
				reason: "admin.settings.secret_redacted",
			},
			afterValue: value,
		};
	}

	const parsed = await parseProposedValue(key, target);
	if (!parsed.ok) {
		return { item: { key, group: def.group, before, after, status: "invalid", reason: parsed.code }, afterValue: value };
	}

	const status = itemStatus(input.kind, before, after);
	return {
		item: {
			key,
			group: def.group,
			before,
			after,
			status,
			...(def.restartRequired ? { restartRequired: true } : {}),
		},
		afterValue: parsed.value,
	};
}

function finalizePlan(kind: SettingsChangePlanInput["kind"], items: SettingsChangePlanItem[]): SettingsChangePlan {
	const changedKeys = items.flatMap((item) =>
		(item.status === "changed" || item.status === "reset") && isSettingKey(item.key) ? [item.key] : [],
	);
	const effects = effectNames(requiredSideEffects(changedKeys));
	for (const item of items) {
		if (item.status === "changed" || item.status === "reset") item.sideEffects = effects;
	}

	return {
		kind,
		items,
		changed: changedKeys.length,
		invalid: items.filter((item) => item.status === "invalid").length,
		restartRequired: changedKeys.some((key) => SYSTEM_SETTINGS[key].restartRequired === true),
	};
}

/** Pure preview: validates exactly like a write but never persists, broadcasts or triggers side effects. */
export async function buildSettingsChangePlan(input: SettingsChangePlanInput): Promise<SettingsChangePlan> {
	await systemSettingsService.init();
	const proposed = new Map<string, unknown>(Object.entries(input.settings ?? {}));
	const keys = input.kind === "reset" ? (input.keys ?? [...SETTING_KEYS]) : Object.keys(input.settings ?? {});
	const afterValues = new Map<SettingKey, unknown>();
	const items: SettingsChangePlanItem[] = [];

	for (const rawKey of keys) {
		const planned = await planOneKey(rawKey, input, proposed);
		items.push(planned.item);
		if (isSettingKey(planned.item.key)) afterValues.set(planned.item.key, planned.afterValue);
	}

	if (items.every((item) => item.status !== "invalid")) {
		try {
			assertCrossFieldSettings(input.settings ?? {}, afterValues);
		} catch (error) {
			const code = errorCode(error, "admin.settings.invalid_value");
			for (const item of items) {
				if (item.status === "changed" || item.status === "reset") {
					item.status = "invalid";
					item.reason = code;
				}
			}
		}
	}

	return finalizePlan(input.kind, items);
}
