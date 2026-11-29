import type { SettingDefinition } from "@/config/system-settings.types";
import { SystemSettingsCreator } from "@/config/system-settings.utils";
import { createValueCodecs } from "@/config/value-codecs.utils";

const creator = SystemSettingsCreator("system");
const stringCodec = createValueCodecs().string();

const TIME_OF_DAY = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Empty means disabled; otherwise a local 24-hour `HH:MM` value. */
function timeOfDaySetting(key: string): SettingDefinition<string> {
	return {
		key,
		group: "system",
		type: "string",
		default: "",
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
export const NOTIFICATIONS_SETTINGS_DEFINITIONS = {
	"notifications.disabledCategories": creator.stringArray("notifications.disabledCategories", []),
	"notifications.digestWindowMinutes": creator.number("notifications.digestWindowMinutes", 0, 1440, 0, { unit: "min" }),
	"notifications.quietHoursStart": timeOfDaySetting("notifications.quietHoursStart"),
	"notifications.quietHoursEnd": timeOfDaySetting("notifications.quietHoursEnd"),
	"notifications.channelLimitPerHour": creator.number("notifications.channelLimitPerHour", 0, 1_000, 0),
} as const;
