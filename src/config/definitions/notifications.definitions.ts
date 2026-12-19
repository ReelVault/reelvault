import { defineSettings, type KeyedDefinition, SystemSettingsCreator } from "@/config/system-settings.utils";
import { createValueCodecs } from "@/config/value-codecs.utils";

const creator = SystemSettingsCreator("system");
const stringCodec = createValueCodecs().string();

const TIME_OF_DAY = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Empty means disabled; otherwise a local 24-hour `HH:MM` value. */
function timeOfDaySetting<K extends string>(key: K): KeyedDefinition<K, string> {
	return {
		key,
		group: "system",
		type: "string",
		default: "",
		onChange: { class: "none" },
		parse: (raw) => (TIME_OF_DAY.test(raw.trim()) ? raw.trim() : ""),
		validate: (raw) => {
			const value = raw.trim();

			return value === "" || TIME_OF_DAY.test(value) ? value : null;
		},
		serialize: (value) => stringCodec.serialize(String(value)),
	};
}

/**
 * Delivery controls stay in the existing `system` settings group so the admin
 * settings route contract is unchanged. Every control is off until configured:
 * digesting or delaying a notification can lose something important.
 */
export const NOTIFICATIONS_SETTINGS_DEFINITIONS = defineSettings(
	creator.stringArray("notifications.disabledCategories", []),
	creator.number("notifications.digestWindowMinutes", 0, 1440, 0, { unit: "min" }),
	timeOfDaySetting("notifications.quietHoursStart"),
	timeOfDaySetting("notifications.quietHoursEnd"),
	creator.number("notifications.channelLimitPerHour", 0, 1_000, 0),
	creator.number("notifications.coalesceQuietWindowMs", 30_000, 3_600_000, 300_000, { unit: "ms" }),
	creator.number("notifications.adminFailureDedupMs", 60_000, 86_400_000, 21_600_000, { unit: "ms" }),
	creator.number("notifications.channelDeliveryTimeoutMs", 1_000, 60_000, 15_000, { unit: "ms" }),
	// Push hands the notification id, type and link, with each phone's token, to Expo Push Service, a third party
	// outside the server. It stays off until an administrator enables it; phones cannot register while it is off.
	creator.boolean("notifications.pushEnabled", false),
	// Core webhook. The URL and the type list are ordinary settings; the signing
	// secret is stored encrypted and is never returned by a settings read.
	creator.string("notifications.webhookUrl", "", { redaction: "url" }),
	creator.string("notifications.webhookTypes", ""),
	// Marked secret: every reads/export/audit view publishes a marker, never the ciphertext.
	creator.string("notifications.webhookSecretEncrypted", "", { redaction: "secret" }),
);
