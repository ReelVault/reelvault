import { env } from "@/config/env.config";
import { defineSettings, SystemSettingsCreator } from "@/config/system-settings.utils";
import { splitCommaList } from "@/utils/array/array.utils";
import { isUsableOriginEntry } from "@/utils/http/origin-entry.utils";

const creator = SystemSettingsCreator("network");

export const NETWORK_SETTINGS_DEFINITIONS = defineSettings(
	creator.stringArray("network.allowedOrigins", splitCommaList(env.APP_ALLOWED_ORIGINS), {}, { validateItem: isUsableOriginEntry }),

	// Host names the server answers to, beyond localhost, IP literals and APP_PUBLIC_URL. Empty keeps the Host check off.
	creator.stringArray("network.allowedHosts", []),
	// Browsers on private and local-domain addresses get CORS only when this is on; same-origin requests on loopback, local-network or configured hosts are always accepted.
	creator.boolean("network.trustLocalNetworks", false),
	// Cookies stay host-only unless this is on: auth Set-Cookie headers then get a Domain
	// for the trusted Origin host, shared with its subdomains. APP_COOKIE_DOMAIN overrides.
	creator.boolean("network.shareCookiesAcrossSubdomains", false),

	// Global per-IP request budget. A REELVAULT_RATE_LIMIT_* env hatch overrides it (platform.config.ts).
	creator.number("network.rateLimit.globalMax", 100, 1_000_000, 1000),
	creator.number("network.rateLimit.routeMultiplier", 1, 10_000, 1),
	// Per-route budgets, `name=max,name=max`. Only tunable read-only buckets accept an entry; see rate-limit-overrides.ts.
	creator.string("network.rateLimit.routeOverrides", ""),
);
