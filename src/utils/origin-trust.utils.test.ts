import { afterEach, describe, expect, it } from "bun:test";
import { systemSettingsStore } from "@/config/system-settings.store";
import {
	getTrustedOriginPatterns,
	isLocalNetworkHost,
	isOriginAllowed,
	isUsableOriginEntry,
	resolvePublicOrigin,
	wildcardPatternToRegex,
} from "./origin-trust.utils";

// The settings store is process-global — never leak overrides into other tests.
afterEach(() => systemSettingsStore.clearRuntimeValues());

const REGEX_ALLOWED_ORIGIN = /^https:\/\/regex\.example$/;

describe("isUsableOriginEntry", () => {
	it("accepts URLs, bare hosts and wildcard patterns", () => {
		expect(isUsableOriginEntry("http://localhost:3000")).toBe(true);
		expect(isUsableOriginEntry("https://example.com")).toBe(true);
		expect(isUsableOriginEntry("example.com")).toBe(true);
		expect(isUsableOriginEntry(" http://*.ts:* ")).toBe(true);
	});

	it("rejects empty and unparseable entries a typo would produce", () => {
		expect(isUsableOriginEntry("")).toBe(false);
		expect(isUsableOriginEntry("   ")).toBe(false);
		expect(isUsableOriginEntry("http://")).toBe(false);
		expect(isUsableOriginEntry("http://exa mple.com")).toBe(false);
	});
});

describe("getTrustedOriginPatterns", () => {
	it("includes the native shells and every private-network range", () => {
		const patterns = getTrustedOriginPatterns();
		const privateRanges = [
			"tauri://localhost",
			"http://tauri.localhost",
			"capacitor://localhost",
			"https://*.reelvault.mobile",
			"http://localhost:*",
			"https://localhost:*",
			"http://127.0.0.1:*",
			"https://127.0.0.1:*",
			"http://10.*:*",
			"https://10.*:*",
			...Array.from({ length: 16 }, (_, index) => `http://172.${16 + index}.*:*`),
			"http://192.168.*:*",
			"https://192.168.*:*",
			"http://*.lan:*",
			"https://*.lan:*",
			"http://*.local:*",
			"https://*.local:*",
			"http://*.home:*",
			"https://*.home:*",
			"http://*.home.arpa:*",
			"https://*.home.arpa:*",
			"http://*.internal:*",
			"https://*.internal:*",
		];

		expect(patterns).toEqual(expect.arrayContaining(privateRanges));
	});

	it("picks up allowed-origin setting changes without a restart", () => {
		expect(getTrustedOriginPatterns()).not.toContain("https://bench.example");

		systemSettingsStore.setRuntimeValue("network.allowedOrigins", ["https://bench.example"]);
		expect(getTrustedOriginPatterns()).toContain("https://bench.example");

		systemSettingsStore.clearRuntimeValues();
		expect(getTrustedOriginPatterns()).not.toContain("https://bench.example");
	});
});

describe("isLocalNetworkHost", () => {
	it("identifies loopback hosts", () => {
		expect(isLocalNetworkHost("localhost")).toBe(true);
		expect(isLocalNetworkHost("127.0.0.1")).toBe(true);
		expect(isLocalNetworkHost("::1")).toBe(true);
		expect(isLocalNetworkHost("[::1]")).toBe(true);
	});

	it("identifies private IPv4 addresses (RFC 1918)", () => {
		expect(isLocalNetworkHost("192.168.1.20")).toBe(true);
		expect(isLocalNetworkHost("192.168.0.1")).toBe(true);
		expect(isLocalNetworkHost("10.0.0.5")).toBe(true);
		expect(isLocalNetworkHost("10.254.1.1")).toBe(true);
		expect(isLocalNetworkHost("172.16.0.10")).toBe(true);
		expect(isLocalNetworkHost("172.24.1.1")).toBe(true);
		expect(isLocalNetworkHost("172.31.255.255")).toBe(true);
	});

	it("identifies local domain suffixes", () => {
		expect(isLocalNetworkHost("reelvault.lan")).toBe(true);
		expect(isLocalNetworkHost("sub.nas.lan")).toBe(true);
		expect(isLocalNetworkHost("server.local")).toBe(true);
		expect(isLocalNetworkHost("mybox.home")).toBe(true);
		expect(isLocalNetworkHost("vault.home.arpa")).toBe(true);
		expect(isLocalNetworkHost("app.internal")).toBe(true);
		expect(isLocalNetworkHost("lan")).toBe(true);
		expect(isLocalNetworkHost("internal")).toBe(true);
	});

	it("rejects public domains and public IP addresses", () => {
		expect(isLocalNetworkHost("google.com")).toBe(false);
		expect(isLocalNetworkHost("8.8.8.8")).toBe(false);
		expect(isLocalNetworkHost("1.1.1.1")).toBe(false);
		expect(isLocalNetworkHost("mycustomdomain.org")).toBe(false);
		expect(isLocalNetworkHost("172.32.0.1")).toBe(false);
		expect(isLocalNetworkHost("172.15.0.1")).toBe(false);
	});
});

describe("wildcardPatternToRegex", () => {
	it("matches custom Tailscale / VPN patterns with ports", () => {
		const regex = wildcardPatternToRegex("http://*.ts:*");
		expect(regex.test("http://reelvault.ts:3000")).toBe(true);
		expect(regex.test("http://my-node.ts:8080")).toBe(true);
		expect(regex.test("https://reelvault.ts:3000")).toBe(false);
	});

	it("matches any protocol wildcard patterns", () => {
		const regex = wildcardPatternToRegex("*://reelvault.lan:*");
		expect(regex.test("http://reelvault.lan:3000")).toBe(true);
		expect(regex.test("https://reelvault.lan:443")).toBe(true);
		expect(regex.test("http://other.lan:3000")).toBe(false);
	});

	it("treats an IP-shaped wildcard as the rest of the numeric host", () => {
		const regex = wildcardPatternToRegex("http://192.168.*:*");
		expect(regex.test("http://192.168.1.20:3000")).toBe(true);
		expect(regex.test("http://192.168.255.255:8080")).toBe(true);
		expect(regex.test("http://192.168.evil.com:3000")).toBe(false);
	});

	it("adds a scheme to a bare wildcard pattern", () => {
		const regex = wildcardPatternToRegex("*.lan:3000");
		expect(regex.test("http://nas.lan:3000")).toBe(true);
		expect(regex.test("https://nas.lan:3000")).toBe(true);
		expect(regex.test("http://nas.lan:3001")).toBe(false);
	});

	it("matches a path wildcard literally after the host", () => {
		const regex = wildcardPatternToRegex("https://example.com/api/*");
		expect(regex.test("https://example.com/api/v1/items")).toBe(true);
		expect(regex.test("https://example.com/other")).toBe(false);
	});
});

describe("isOriginAllowed", () => {
	it("allows loopback origins and refuses LAN and local-domain origins by default", () => {
		expect(isOriginAllowed("http://localhost:3000")).toBe(true);
		expect(isOriginAllowed("http://127.0.0.1:3000")).toBe(true);
		expect(isOriginAllowed("http://192.168.1.20:3000")).toBe(false);
		expect(isOriginAllowed("http://reelvault.lan:3000")).toBe(false);
		expect(isOriginAllowed("http://server.local:3000")).toBe(false);
	});

	it("trusts LAN and local-domain origins once the local network setting is on", () => {
		systemSettingsStore.setRuntimeValue("network.trustLocalNetworks", true);

		expect(isOriginAllowed("http://192.168.1.20:3000")).toBe(true);
		expect(isOriginAllowed("http://reelvault.lan:3000")).toBe(true);
		expect(isOriginAllowed("http://server.local:3000")).toBe(true);
	});

	it("accepts the server's own origin even when it is a LAN address and the local network setting is off", () => {
		expect(isOriginAllowed("http://192.168.1.20:3000", undefined, "http://192.168.1.20:3000/v1/auth/session")).toBe(true);
		expect(isOriginAllowed("https://reelvault.lan", undefined, "https://reelvault.lan/v1/events")).toBe(true);
	});

	it("refuses another origin on the same LAN address, or the same host on another port", () => {
		expect(isOriginAllowed("http://192.168.1.30:3000", undefined, "http://192.168.1.20:3000/v1/auth/session")).toBe(false);
		expect(isOriginAllowed("http://192.168.1.20:3001", undefined, "http://192.168.1.20:3000/v1/auth/session")).toBe(false);
	});

	it("allows Tauri desktop custom-protocol origins", () => {
		expect(isOriginAllowed("tauri://localhost")).toBe(true);
		expect(isOriginAllowed("http://tauri.localhost")).toBe(true);
	});

	it("allows Capacitor shell origins (Android appId host, iOS capacitor scheme)", () => {
		expect(isOriginAllowed("https://pl.reelvault.mobile")).toBe(true);
		expect(isOriginAllowed("capacitor://localhost")).toBe(true);
		// A foreign https origin is NOT covered by the appId-host rule.
		expect(isOriginAllowed("https://evil.reelvault.mobile.example.com")).toBe(false);
	});

	it("allows origins matching explicit rules", () => {
		expect(isOriginAllowed("http://my-node.ts:3000", ["http://*.ts:*"])).toBe(true);
		expect(isOriginAllowed("https://mojadomena.pl", ["https://mojadomena.pl"])).toBe(true);
		expect(isOriginAllowed("https://bare.example", ["bare.example"])).toBe(true);
		expect(isOriginAllowed("https://regex.example", [REGEX_ALLOWED_ORIGIN])).toBe(true);
	});

	it("does not let an IP wildcard match an attacker-controlled hostname", () => {
		expect(isOriginAllowed("http://192.168.evil.com:3000", ["http://192.168.*:*"])).toBe(false);
	});

	it("rejects untrusted external domains when not configured", () => {
		expect(isOriginAllowed("https://malicious-site.com")).toBe(false);
		expect(isOriginAllowed("http://untrusted-public-ip.com:3000")).toBe(false);
		expect(isOriginAllowed(null)).toBe(false);
		expect(isOriginAllowed("")).toBe(false);
	});
});

describe("origin trust decisions", () => {
	it("rejects native-shell lookalikes and non-http schemes", () => {
		expect(isOriginAllowed("tauri://evil")).toBe(false);
		expect(isOriginAllowed("http://tauri.localhost.evil.com")).toBe(false);
		expect(isOriginAllowed("ftp://example.com")).toBe(false);
		expect(isOriginAllowed("file://localhost")).toBe(false);
	});

	it("keeps the HTTPS loopback shell origin trusted while LAN trust is off", () => {
		systemSettingsStore.setRuntimeValue("network.trustLocalNetworks", false);

		expect(isOriginAllowed("http://192.168.1.20:3000")).toBe(false);
		expect(isOriginAllowed("https://localhost")).toBe(true);
	});

	it("rejects malformed and non-http origins even when an explicit rule matches", () => {
		expect(isOriginAllowed("not a url")).toBe(false);
		expect(isOriginAllowed("ftp://example.com", ["ftp://example.com"])).toBe(false);
	});

	it("allows origins from the dynamic allowlist without a restart", () => {
		systemSettingsStore.setRuntimeValue("network.allowedOrigins", ["https://app.example.com", "https://*.apps.example.com"]);

		expect(isOriginAllowed("https://app.example.com")).toBe(true);
		expect(isOriginAllowed("https://media.apps.example.com")).toBe(true);
		expect(isOriginAllowed("https://other.example.com")).toBe(false);
	});

	it("allows a single dynamic allowlist origin", () => {
		systemSettingsStore.setRuntimeValue("network.allowedOrigins", ["https://single.example.com"]);

		expect(isOriginAllowed("https://single.example.com")).toBe(true);
		expect(isOriginAllowed("https://other.example.com")).toBe(false);
	});

	it("keeps the native shell patterns when a dynamic allowlist is configured", () => {
		systemSettingsStore.setRuntimeValue("network.allowedOrigins", ["https://app.example.com"]);

		const patterns = getTrustedOriginPatterns();

		expect(patterns).toContain("tauri://localhost");
		expect(patterns).toContain("capacitor://localhost");
		expect(patterns).toContain("https://app.example.com");
	});
});

describe("resolvePublicOrigin", () => {
	it("uses the configured public origin even when the request arrived on another host", () => {
		const request = new Request("http://192.168.1.20:3000/v1/quick-connect/initiate");

		expect(resolvePublicOrigin(request, "https://reelvault.example")).toBe("https://reelvault.example");
	});

	it("falls back to the origin the request arrived on when no public URL is configured", () => {
		const request = new Request("http://192.168.1.20:3000/v1/quick-connect/initiate");

		expect(resolvePublicOrigin(request, null)).toBe("http://192.168.1.20:3000");
	});
});
