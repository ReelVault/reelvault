import { afterEach, describe, expect, test } from "bun:test";
import { systemSettingsStore } from "@/config/system-settings.store";
import { trustedOriginsFor } from "@/integrations/better-auth/better-auth.config";
import { isOriginAllowed } from "@/utils/http/origin-trust.utils";

// The settings store is process-global: never leak a LAN setting into other tests.
afterEach(() => systemSettingsStore.clearRuntimeValues());

const LAN_PATTERNS = ["http://10.*:*", "https://192.168.*:*", "http://172.16.*:*", "http://*.lan:*", "https://*.home.arpa:*"];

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
		expect(patterns).toContain("http://127.0.0.1:*");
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
