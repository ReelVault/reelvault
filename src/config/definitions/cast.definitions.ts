import { defineSettings, SystemSettingsCreator } from "@/config/system-settings.utils";

// The group is `streaming`, not a group of its own: the SDK's settings group union is closed, so a new group would be a contract change.
const creator = SystemSettingsCreator("streaming");

/**
 * Casting to a receiver that sends no cookies. Off until the feature has been checked on a real device: while it is off the server
 * issues no cast links and refuses the links already issued.
 */
export const CAST_SETTINGS_DEFINITIONS = defineSettings(creator.boolean("cast.enabled", false));
