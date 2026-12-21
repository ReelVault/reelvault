import { afterEach, describe, expect, test } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";
import {
	betterAuthLogger,
	readSessionLifetimeSeconds,
	resolveBetterAuthBaseUrl,
	trustedOriginsFor,
} from "@/integrations/better-auth/better-auth.config";
import { isOriginAllowed } from "@/utils/http/origin-trust.utils";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";

// The settings store is process-global: never leak a LAN setting into other tests.
afterEach(() => systemSettingsStore.clearRuntimeValues());

const LAN_PATTERNS = ["http://10.*:*", "https://192.168.*:*", "http://172.16.*:*", "http://*.lan:*", "https://*.home.arpa:*"];

/** Every static trusted-origin pattern in order, before any env-configured public URL or allowed origin. */
const STATIC_PREFIX_TRUST_ON = [
	"tauri://localhost",
	"http://tauri.localhost",
	"capacitor://localhost",
	"https://pl.reelvault.mobile",
	"http://localhost:*",
	"http://127.*:*",
	"http://[::1]:*",
	"https://localhost:*",
	"https://127.*:*",
	"https://[::1]:*",
	"http://10.*:*",
	"https://10.*:*",
	"http://172.16.*:*",
	"http://172.17.*:*",
	"http://172.18.*:*",
	"http://172.19.*:*",
	"http://172.20.*:*",
	"http://172.21.*:*",
	"http://172.22.*:*",
	"http://172.23.*:*",
	"http://172.24.*:*",
	"http://172.25.*:*",
	"http://172.26.*:*",
	"http://172.27.*:*",
	"http://172.28.*:*",
	"http://172.29.*:*",
	"http://172.30.*:*",
	"http://172.31.*:*",
	...Array.from({ length: 16 }, (_, index) => `https://172.${16 + index}.*:*`),
	"http://192.168.*:*",
	"https://192.168.*:*",
	"http://*.lan:*",
	"http://*.local:*",
	"http://*.home:*",
	"http://*.home.arpa:*",
	"http://*.internal:*",
	"https://*.lan:*",
	"https://*.local:*",
	"https://*.home:*",
	"https://*.home.arpa:*",
	"https://*.internal:*",
];

/** A request to the server itself, so the same-origin rule never decides for the origin under test. */
function requestFrom(origin: string | undefined): Request {
	return new Request("http://reelvault.test:3000/v1/auth/session", { headers: origin ? { origin } : {} });
}

describe("Better Auth trusted origins", () => {
	test("omits the LAN patterns while LAN trust is off, and keeps loopback", () => {
		systemSettingsStore.setRuntimeValue("network.trustLocalNetworks", false);

		const patterns = trustedOriginsFor(undefined);

		expect(LAN_PATTERNS.filter((pattern) => patterns.includes(pattern))).toEqual([]);
		expect(patterns).toContain("http://localhost:*");
		expect(patterns).toContain("http://127.*:*");
	});

	test("lists the LAN patterns once LAN trust is on", () => {
		systemSettingsStore.setRuntimeValue("network.trustLocalNetworks", true);

		const patterns = trustedOriginsFor(undefined);

		expect(LAN_PATTERNS.filter((pattern) => patterns.includes(pattern))).toEqual(LAN_PATTERNS);
	});

	test("keeps an LAN pattern the operator named in the allowed origins while LAN trust is off", () => {
		systemSettingsStore.setRuntimeValue("network.trustLocalNetworks", false);
		systemSettingsStore.setRuntimeValue("network.allowedOrigins", ["http://*.lan:*"]);

		expect(trustedOriginsFor(undefined)).toContain("http://*.lan:*");
		expect(trustedOriginsFor(undefined)).not.toContain("http://192.168.*:*");
	});

	test.each([
		["http://localhost:3000", false, true],
		["http://192.168.1.20:3000", false, false],
		["http://reelvault.lan:3000", false, false],
		["https://malicious.example", false, false],
		["http://192.168.1.20:3000", true, true],
		["http://reelvault.lan:3000", true, true],
	])("trusts the request origin %s with LAN trust %p exactly when isOriginAllowed does: %p", (origin, lanTrust, trusted) => {
		systemSettingsStore.setRuntimeValue("network.trustLocalNetworks", lanTrust);

		expect(trustedOriginsFor(requestFrom(origin)).includes(origin)).toBe(trusted);
		expect(isOriginAllowed(origin, undefined, "http://reelvault.test:3000/v1/auth/session")).toBe(trusted);
	});
});

describe("Better Auth trusted origin lists", () => {
	// Exact-prefix pins: the static core precedes any env-configured public URL, so the prefix is env-independent.
	test("lists exactly the native-shell and loopback patterns in order while LAN trust is off", () => {
		systemSettingsStore.setRuntimeValue("network.trustLocalNetworks", false);

		expect(trustedOriginsFor(undefined).slice(0, 10)).toEqual([
			"tauri://localhost",
			"http://tauri.localhost",
			"capacitor://localhost",
			"https://pl.reelvault.mobile",
			"http://localhost:*",
			"http://127.*:*",
			"http://[::1]:*",
			"https://localhost:*",
			"https://127.*:*",
			"https://[::1]:*",
		]);
	});

	test("lists every LAN pattern in order after the loopback patterns once LAN trust is on", () => {
		systemSettingsStore.setRuntimeValue("network.trustLocalNetworks", true);

		expect(trustedOriginsFor(undefined).slice(0, STATIC_PREFIX_TRUST_ON.length)).toEqual(STATIC_PREFIX_TRUST_ON);
	});

	test("keeps the operator-named LAN pattern in its static position while LAN trust is off", () => {
		systemSettingsStore.setRuntimeValue("network.trustLocalNetworks", false);
		systemSettingsStore.setRuntimeValue("network.allowedOrigins", ["http://*.lan:*"]);

		expect(trustedOriginsFor(undefined).slice(0, 11)).toEqual([
			"tauri://localhost",
			"http://tauri.localhost",
			"capacitor://localhost",
			"https://pl.reelvault.mobile",
			"http://localhost:*",
			"http://127.*:*",
			"http://[::1]:*",
			"https://localhost:*",
			"https://127.*:*",
			"https://[::1]:*",
			"http://*.lan:*",
		]);
	});

	test("drops a bare wildcard allowed origin and keeps a configured localhost origin at the end", () => {
		systemSettingsStore.setRuntimeValue("network.allowedOrigins", ["*", "http://localhost:9999"]);

		const patterns = trustedOriginsFor(undefined);

		expect(patterns).not.toContain("*");
		expect(patterns.at(-1)).toBe("http://localhost:9999");
	});

	test("re-derives the list when a settings write changes the allowed origins, and holds it across repeated calls", () => {
		systemSettingsStore.setRuntimeValue("network.allowedOrigins", ["https://a.example"]);

		expect(trustedOriginsFor(undefined).at(-1)).toBe("https://a.example");
		// Repeated call at the same revision: identical content, last entry unchanged.
		expect(trustedOriginsFor(undefined).at(-1)).toBe("https://a.example");

		systemSettingsStore.setRuntimeValue("network.allowedOrigins", ["https://b.example"]);

		const afterBump = trustedOriginsFor(undefined);
		expect(afterBump.at(-1)).toBe("https://b.example");
		expect(afterBump).not.toContain("https://a.example");

		// An unrelated settings write bumps the revision but not the origin list.
		systemSettingsStore.setRuntimeValue("auth.sessionLifetimeDays", 30);

		const afterUnrelatedWrite = trustedOriginsFor(undefined);
		expect(afterUnrelatedWrite.at(-1)).toBe("https://b.example");
		expect(afterUnrelatedWrite).not.toContain("https://a.example");
	});
});

describe("Better Auth base URL", () => {
	test("uses APP_PUBLIC_URL when configured, otherwise derives from APP_HOST and APP_PORT", () => {
		expect(resolveBetterAuthBaseUrl({ appPublicUrl: "https://tv.example.com", appHost: "192.168.1.20", appPort: 3030 })).toEqual({
			baseUrl: "https://tv.example.com/",
			warning: undefined,
		});
		expect(resolveBetterAuthBaseUrl({ appPublicUrl: undefined, appHost: "192.168.1.20", appPort: 4040 })).toEqual({
			baseUrl: "http://192.168.1.20:4040",
			warning: undefined,
		});
		expect(resolveBetterAuthBaseUrl({ appPublicUrl: undefined, appHost: "192.168.1.20", appPort: 4040, appSecure: "true" })).toEqual({
			baseUrl: "https://192.168.1.20:4040",
			warning: undefined,
		});
	});

	test("warns only for a wildcard bind and keeps the localhost fallback", () => {
		const wildcard = resolveBetterAuthBaseUrl({ appPublicUrl: undefined, appHost: "0.0.0.0", appPort: 3030 });
		const unset = resolveBetterAuthBaseUrl({ appPublicUrl: undefined, appHost: undefined, appPort: 3030 });

		expect(wildcard.baseUrl).toBe("http://localhost:3030");
		expect(wildcard.warning).toContain("APP_PUBLIC_URL");
		expect(unset).toEqual({ baseUrl: "http://localhost:3030", warning: undefined });
	});
});

describe("Better Auth session lifetime fallback", () => {
	test("reads a valid stored lifetime in days as seconds", () => {
		expect(readSessionLifetimeSeconds(() => ({ value: "30" }))).toBe(2_592_000);
	});

	test("warns and uses the seven-day default when the stored lifetime is invalid", () => {
		const warnings: unknown[][] = [];
		const warn = stubMethod(betterAuthLogger, "warn", (...args: unknown[]) => {
			warnings.push(args);
		});
		try {
			expect(readSessionLifetimeSeconds(() => ({ value: "not-a-number" }))).toBe(604_800);
		} finally {
			warn.restore();
		}

		expect(warnings).toEqual([
			["Stored auth.sessionLifetimeDays is invalid; using the default session lifetime", { value: "not-a-number" }],
		]);
	});

	test("warns and uses the seven-day default when the settings table cannot be read at boot", () => {
		const warnings: unknown[][] = [];
		const warn = stubMethod(betterAuthLogger, "warn", (...args: unknown[]) => {
			warnings.push(args);
		});
		const failure = new Error("database is locked");
		try {
			expect(
				readSessionLifetimeSeconds(() => {
					throw failure;
				}),
			).toBe(604_800);
		} finally {
			warn.restore();
		}

		expect(warnings).toEqual([
			["Could not read auth.sessionLifetimeDays at boot; using the default session lifetime until restart", { error: failure }],
		]);
	});
});
