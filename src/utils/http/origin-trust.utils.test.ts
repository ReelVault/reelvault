import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { checkProperty, custom } from "../../../tests/helpers/property.helper";
import { parseOriginUrl } from "./http.utils";
import { isUsableOriginEntry } from "./origin-entry.utils";
import {
	clearRequestOriginMemo,
	getTrustedOriginPatterns,
	isLocalNetworkHost,
	isOriginAllowed,
	isRequestOriginAllowed,
	isWebSocketOriginAllowed,
	resolvePublicOrigin,
	wildcardPatternToRegex,
} from "./origin-trust.utils";

// Every origin evaluation parses the Origin and the request URL, so counting parses counts evaluations.
let parseOriginUrlCalls = 0;
const realParseOriginUrl = parseOriginUrl;
mockModuleWithRealExports("@/utils/http/http.utils", {
	parseOriginUrl: (origin: string) => {
		parseOriginUrlCalls += 1;

		return realParseOriginUrl(origin);
	},
});

afterAll(() => restoreModuleMocks());

// The settings store is process-global — never leak overrides into other tests.
afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
	clearRequestOriginMemo();
});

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

	it("rejects a bare wildcard host that names no host label", () => {
		expect(isUsableOriginEntry("*")).toBe(false);
		expect(isUsableOriginEntry("http://*")).toBe(false);
		expect(isUsableOriginEntry("https://*:*")).toBe(false);
		expect(isUsableOriginEntry("*://*")).toBe(false);
	});
});

describe("getTrustedOriginPatterns", () => {
	it("includes the native shells and every private-network range", () => {
		const patterns = getTrustedOriginPatterns();
		const privateRanges = [
			"tauri://localhost",
			"http://tauri.localhost",
			"capacitor://localhost",
			"https://pl.reelvault.mobile",
			"http://localhost:*",
			"https://localhost:*",
			"http://127.*:*",
			"https://127.*:*",
			"http://[::1]:*",
			"https://[::1]:*",
			"http://10.*:*",
			"https://10.*:*",
			...Array.from({ length: 16 }, (_, index) => `http://172.${16 + index}.*:*`),
			...Array.from({ length: 16 }, (_, index) => `https://172.${16 + index}.*:*`),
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

describe("APP_ALLOWED_ORIGINS seeding", () => {
	it("seeds the allowed-origin default and a stored override removes the env entry", () => {
		const script = `const { systemSettingsStore } = await import("./src/config/system-settings.store.ts");
const { isOriginAllowed } = await import("./src/utils/http/origin-trust.utils.ts");
const initial = isOriginAllowed("https://env-seed.example");
systemSettingsStore.setRuntimeValue("network.allowedOrigins", ["https://ui.example"]);
console.log(JSON.stringify({ initial, after: isOriginAllowed("https://env-seed.example"), ui: isOriginAllowed("https://ui.example") }));`;
		const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
			cwd: join(import.meta.dir, "../../.."),
			env: {
				...Bun.env,
				NODE_ENV: "test",
				APP_ALLOWED_ORIGINS: "https://env-seed.example",
				BETTER_AUTH_SECRET: "test-secret-with-at-least-32-characters",
			},
		});

		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.stdout.toString())).toEqual({ initial: true, after: false, ui: true });
	});
});

describe("isLocalNetworkHost", () => {
	it("identifies loopback hosts", () => {
		expect(isLocalNetworkHost("localhost")).toBe(true);
		expect(isLocalNetworkHost("127.0.0.1")).toBe(true);
		expect(isLocalNetworkHost("127.0.0.2")).toBe(true);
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

	it("never matches a bare wildcard host, including numeric literal origins", () => {
		for (const pattern of ["*", "http://*", "https://*:*", "*://*"]) {
			const regex = wildcardPatternToRegex(pattern);
			expect(regex.test("http://8.8.8.8")).toBe(false);
			expect(regex.test("https://8.8.8.8:3000")).toBe(false);
			expect(regex.test("https://evil.example")).toBe(false);
		}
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
		// 127/8 is loopback as a whole, not only 127.0.0.1.
		expect(isOriginAllowed("http://127.0.0.2:3000")).toBe(true);
		expect(isOriginAllowed("http://192.168.1.20:3000")).toBe(false);
		expect(isOriginAllowed("http://reelvault.lan:3000")).toBe(false);
		expect(isOriginAllowed("http://server.local:3000")).toBe(false);
	});

	it("trusts LAN and local-domain origins once the local network setting is on", () => {
		systemSettingsStore.setRuntimeValue("network.trustLocalNetworks", true);

		expect(isOriginAllowed("http://192.168.1.20:3000")).toBe(true);
		expect(isOriginAllowed("http://reelvault.lan:3000")).toBe(true);
		expect(isOriginAllowed("http://server.local:3000")).toBe(true);
		expect(isOriginAllowed("http://[fd00::1]:3000")).toBe(true);
		expect(isOriginAllowed("http://[fe80::1]:3000")).toBe(true);
		expect(isOriginAllowed("http://100.64.0.7:3000")).toBe(true);
		expect(isOriginAllowed("http://169.254.7.7:3000")).toBe(true);
	});

	it("refuses IPv6 unique-local origins while the local network setting is off", () => {
		expect(isOriginAllowed("http://[fd00::1]:3000")).toBe(false);
		expect(isOriginAllowed("http://[fe80::1]:3000")).toBe(false);
		expect(isOriginAllowed("http://[2001:db8::1]:3000")).toBe(false);
	});

	it("accepts the server's own origin even when it is a LAN address and the local network setting is off", () => {
		expect(isOriginAllowed("http://192.168.1.20:3000", undefined, "http://192.168.1.20:3000/v1/auth/session")).toBe(true);
		expect(isOriginAllowed("https://reelvault.lan", undefined, "https://reelvault.lan/v1/events")).toBe(true);
		expect(isOriginAllowed("http://[fd00::5]:3000", undefined, "http://[fd00::5]:3000/v1/auth/session")).toBe(true);
	});

	it("refuses another origin on the same LAN address, or the same host on another port", () => {
		expect(isOriginAllowed("http://192.168.1.30:3000", undefined, "http://192.168.1.20:3000/v1/auth/session")).toBe(false);
		expect(isOriginAllowed("http://192.168.1.20:3001", undefined, "http://192.168.1.20:3000/v1/auth/session")).toBe(false);
	});

	it("refuses a public host name that only matches because Host and Origin agree", () => {
		expect(isOriginAllowed("http://evil.example", undefined, "http://evil.example/v1/auth/logout")).toBe(false);
		expect(isOriginAllowed("http://evil.example:3030", undefined, "http://evil.example:3030/v1/auth/logout")).toBe(false);
		expect(isOriginAllowed("http://8.8.8.8:3030", undefined, "http://8.8.8.8:3030/v1/auth/logout")).toBe(false);
	});

	it("accepts the server's own loopback origin on a state-changing request", () => {
		expect(isOriginAllowed("http://localhost:3030", undefined, "http://localhost:3030/v1/auth/logout")).toBe(true);
		expect(isOriginAllowed("http://127.0.0.1:3030", undefined, "http://127.0.0.1:3030/v1/auth/logout")).toBe(true);
	});

	it("accepts the server's own origin on a configured public host name and refuses an unlisted one", () => {
		systemSettingsStore.setRuntimeValue("network.allowedHosts", ["media.example.com"]);

		expect(isOriginAllowed("http://media.example.com:3030", undefined, "http://media.example.com:3030/v1/auth/logout")).toBe(true);
		expect(isOriginAllowed("http://other.example.com:3030", undefined, "http://other.example.com:3030/v1/auth/logout")).toBe(false);
	});

	it("trusts exactly the hostnames in a mixed allowed-hosts list, in every entry form", () => {
		systemSettingsStore.setRuntimeValue("network.allowedHosts", [
			"https://first.example.com:8443",
			"second.example.com",
			"http://THIRD.example.com",
			"not a url at all",
			"https://*.wild.example.com",
			"http://exa mple.com",
			"https://media.example.com",
		]);

		expect(isOriginAllowed("http://media.example.com:3030", undefined, "http://media.example.com:3030/v1/auth/logout")).toBe(true);
		expect(isOriginAllowed("http://first.example.com:3030", undefined, "http://first.example.com:3030/v1/auth/logout")).toBe(true);
		expect(isOriginAllowed("http://second.example.com:3030", undefined, "http://second.example.com:3030/v1/auth/logout")).toBe(true);
		expect(isOriginAllowed("http://third.example.com:3030", undefined, "http://third.example.com:3030/v1/auth/logout")).toBe(true);
		expect(isOriginAllowed("http://absent.example.com:3030", undefined, "http://absent.example.com:3030/v1/auth/logout")).toBe(false);
		expect(isOriginAllowed("http://wild.example.com:3030", undefined, "http://wild.example.com:3030/v1/auth/logout")).toBe(false);
	});

	it("stops trusting a hostname removed from allowed-hosts without a restart", () => {
		systemSettingsStore.setRuntimeValue("network.allowedHosts", ["media.example.com"]);
		expect(isOriginAllowed("http://media.example.com:3030", undefined, "http://media.example.com:3030/v1/auth/logout")).toBe(true);

		systemSettingsStore.setRuntimeValue("network.allowedHosts", ["other.example.com"]);
		expect(isOriginAllowed("http://media.example.com:3030", undefined, "http://media.example.com:3030/v1/auth/logout")).toBe(false);
		expect(isOriginAllowed("http://other.example.com:3030", undefined, "http://other.example.com:3030/v1/auth/logout")).toBe(true);
	});

	it("accepts a public self-origin listed in the allowed origins", () => {
		systemSettingsStore.setRuntimeValue("network.allowedOrigins", ["https://configured.example.com"]);

		expect(isOriginAllowed("https://configured.example.com", undefined, "https://configured.example.com/v1/auth/logout")).toBe(true);
	});

	it("allows Tauri desktop custom-protocol origins", () => {
		expect(isOriginAllowed("tauri://localhost")).toBe(true);
		expect(isOriginAllowed("http://tauri.localhost")).toBe(true);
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

describe("native shell and bare wildcard origin rules", () => {
	it("allows only the exact native shell origins", () => {
		expect(isOriginAllowed("https://pl.reelvault.mobile")).toBe(true);
		expect(isOriginAllowed("http://tauri.localhost")).toBe(true);
		expect(isOriginAllowed("capacitor://localhost")).toBe(true);
		expect(isOriginAllowed("tauri://localhost")).toBe(true);
		expect(isOriginAllowed("https://evil.reelvault.mobile")).toBe(false);
		expect(isOriginAllowed("https://evil.reelvault.mobile.example.com")).toBe(false);
		expect(isOriginAllowed("capacitor://evil.example")).toBe(false);
		// Loopback over https is still trusted by the loopback rule, not the native rule.
		expect(isOriginAllowed("https://localhost:8443")).toBe(true);
	});

	it("refuses a native shell origin with an explicit port", () => {
		for (const origin of [
			"tauri://localhost:1234",
			"http://tauri.localhost:1234",
			"capacitor://localhost:1234",
			"https://pl.reelvault.mobile:8443",
		]) {
			expect(isOriginAllowed(origin)).toBe(false);
		}
	});

	it("refuses a bare wildcard allowed origin even for a numeric literal origin", () => {
		expect(isOriginAllowed("https://evil.example", ["*"])).toBe(false);
		expect(isOriginAllowed("http://8.8.8.8", ["*"])).toBe(false);
		expect(isOriginAllowed("http://8.8.8.8", ["http://*"])).toBe(false);
	});
});

describe("isRequestOriginAllowed proxy scheme", () => {
	const originalTrustedProxyCount = serverConfig.network.trustedProxyCount;

	afterEach(() => {
		serverConfig.network.trustedProxyCount = originalTrustedProxyCount;
	});

	function proxiedRequest(forwardedProto: string | null): Request {
		return new Request("http://192.168.1.20:3030/v1/auth/login", {
			method: "POST",
			headers: {
				origin: "https://192.168.1.20:3030",
				...(forwardedProto === null ? {} : { "x-forwarded-proto": forwardedProto }),
			},
		});
	}

	it("accepts an HTTPS Origin when a trusted proxy attests TLS", () => {
		serverConfig.network.trustedProxyCount = 1;

		expect(isRequestOriginAllowed(proxiedRequest("https"))).toBe(true);
	});

	it("refuses an HTTPS Origin when no proxy is trusted", () => {
		serverConfig.network.trustedProxyCount = 0;

		expect(isRequestOriginAllowed(proxiedRequest("https"))).toBe(false);
	});

	it("refuses an HTTPS Origin when the trusted proxy attests plain HTTP", () => {
		serverConfig.network.trustedProxyCount = 1;

		expect(isRequestOriginAllowed(proxiedRequest("http"))).toBe(false);
	});
});

describe("isRequestOriginAllowed per-request memo", () => {
	it("evaluates the origin once per request across the three call sites", () => {
		const request = new Request("http://192.168.1.20:3000/v1/auth/session", {
			headers: { origin: "http://192.168.1.20:3000" },
		});
		parseOriginUrlCalls = 0;

		expect(isRequestOriginAllowed(request)).toBe(true);
		expect(parseOriginUrlCalls).toBe(2);

		parseOriginUrlCalls = 0;
		expect(isRequestOriginAllowed(request)).toBe(true);
		expect(isRequestOriginAllowed(request)).toBe(true);
		expect(parseOriginUrlCalls).toBe(0);
	});

	it("recomputes the decision when the Origin header changes on the same request", () => {
		let origin: string | null = "https://evil.example";
		const request = new Request("http://192.168.1.20:3000/v1/auth/session");
		Object.defineProperty(request, "headers", {
			value: {
				get: (name: string) => (name.toLowerCase() === "origin" ? origin : null),
			},
		});

		expect(isRequestOriginAllowed(request)).toBe(false);

		origin = "http://192.168.1.20:3000";
		expect(isRequestOriginAllowed(request)).toBe(true);

		origin = null;
		expect(isRequestOriginAllowed(request)).toBe(false);
	});

	it("refuses a request without an Origin header", () => {
		const request = new Request("http://192.168.1.20:3000/v1/auth/session");

		expect(isRequestOriginAllowed(request)).toBe(false);
	});

	it("reuses the origin decision across requests whose URLs differ only in query string", () => {
		const first = new Request("http://192.168.1.20:3000/v1/items?cursor=aaa", {
			headers: { origin: "http://192.168.1.20:3000" },
		});
		expect(isRequestOriginAllowed(first)).toBe(true);

		parseOriginUrlCalls = 0;
		const second = new Request("http://192.168.1.20:3000/v1/items?cursor=bbb&page=2", {
			headers: { origin: "http://192.168.1.20:3000" },
		});
		expect(isRequestOriginAllowed(second)).toBe(true);
		expect(parseOriginUrlCalls).toBe(0);
	});

	it("re-decides the origin after an admin settings write flips LAN trust", () => {
		const makeRequest = (cursor: string) =>
			new Request(`http://10.0.0.9:3000/v1/items?cursor=${cursor}`, {
				headers: { origin: "http://192.168.1.20:3000" },
			});

		expect(isRequestOriginAllowed(makeRequest("a"))).toBe(false);

		systemSettingsStore.setRuntimeValue("network.trustLocalNetworks", true);
		expect(isRequestOriginAllowed(makeRequest("b"))).toBe(true);

		systemSettingsStore.setRuntimeValue("network.trustLocalNetworks", false);
		expect(isRequestOriginAllowed(makeRequest("c"))).toBe(false);
	});

	it("re-decides the origin after the allowed-origins setting changes", () => {
		const makeRequest = (cursor: string) =>
			new Request(`http://192.168.1.20:3000/v1/items?cursor=${cursor}`, {
				headers: { origin: "https://app.example.com" },
			});

		expect(isRequestOriginAllowed(makeRequest("a"))).toBe(false);

		systemSettingsStore.setRuntimeValue("network.allowedOrigins", ["https://app.example.com"]);
		expect(isRequestOriginAllowed(makeRequest("b"))).toBe(true);

		systemSettingsStore.clearRuntimeValues();
		expect(isRequestOriginAllowed(makeRequest("c"))).toBe(false);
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

	it("prefers trusted forwarded headers behind a proxy when no public URL is configured", () => {
		const request = new Request("http://127.0.0.1:3030/v1/quick-connect/initiate", {
			headers: { "x-forwarded-proto": "https", "x-forwarded-host": "tv.example.com" },
		});

		expect(resolvePublicOrigin(request, null, 1)).toBe("https://tv.example.com");
		expect(resolvePublicOrigin(request, null, 0)).toBe("http://127.0.0.1:3030");
	});

	it("refuses to build an origin for a request without a Host header and no public URL", () => {
		const request = new Request("http://192.168.1.20:3000/v1/quick-connect/initiate");
		// Bun.serve hands a host-less HTTP/1.0 request an origin-form `url`; `Request` will not construct one.
		Object.defineProperty(request, "url", { value: "/v1/quick-connect/initiate" });

		expect(() => resolvePublicOrigin(request, null)).toThrow(
			expect.objectContaining({ category: "validation", code: "network.host_required" }),
		);
	});
});

function randomLabel(random: () => number): string {
	return Array.from({ length: 1 + Math.floor(random() * 8) }, () => String.fromCharCode(97 + Math.floor(random() * 26))).join("");
}

function matchesPattern(pattern: string, origin: string): boolean {
	return wildcardPatternToRegex(pattern).exec(origin) !== null;
}

describe("origin matching properties", () => {
	it("a bare host rule matches both schemes and never a suffixed host", () => {
		checkProperty(
			custom((random) => `${randomLabel(random)}.${randomLabel(random)}`),
			(host) => {
				expect(matchesPattern(host, `http://${host}`)).toBe(true);
				expect(matchesPattern(host, `https://${host}`)).toBe(true);
				expect(matchesPattern(host, `http://${host}.evil.example`)).toBe(false);
				expect(matchesPattern(host, `http://evil-${host}`)).toBe(false);
			},
			{ runs: 200, seed: 0x4f524947 },
		);
	});

	it("a scheme-less wildcard matches both schemes only under its fixed suffix", () => {
		checkProperty(
			custom((random) => ({ suffix: `${randomLabel(random)}.lan`, subdomain: randomLabel(random) })),
			({ suffix, subdomain }) => {
				const pattern = `*.${suffix}:*`;

				expect(matchesPattern(pattern, `http://${subdomain}.${suffix}:3000`)).toBe(true);
				expect(matchesPattern(pattern, `https://${subdomain}.${suffix}:443`)).toBe(true);
				expect(matchesPattern(pattern, `http://${subdomain}.${suffix}.evil.example:3000`)).toBe(false);
				expect(matchesPattern(pattern, "http://evil.example:3000")).toBe(false);
			},
			{ runs: 200, seed: 0x57494c44 },
		);
	});

	it("an IP-shaped wildcard never matches a host with letters in the wildcard part", () => {
		checkProperty(
			custom((random) => {
				const octet = () => Math.floor(random() * 256);

				return { address: `192.168.${octet()}.${octet()}`, port: 1 + Math.floor(random() * 65535) };
			}),
			({ address, port }) => {
				expect(matchesPattern("192.168.*:*", `http://${address}:${port}`)).toBe(true);
				expect(matchesPattern("192.168.*:*", `http://192.168.evil.example:${port}`)).toBe(false);
				expect(matchesPattern("192.168.*:*", `http://${address}.evil.example:${port}`)).toBe(false);
			},
			{ runs: 200, seed: 0x49504950 },
		);
	});

	it("an explicit bare-host rule accepts https and http origins of that host", () => {
		checkProperty(
			custom((random) => `${randomLabel(random)}.${randomLabel(random)}.example`),
			(host) => {
				expect(isOriginAllowed(`http://${host}`, [host])).toBe(true);
				expect(isOriginAllowed(`https://${host}`, [host])).toBe(true);
				expect(isOriginAllowed(`https://${host}.evil.example`, [host])).toBe(false);
			},
			{ runs: 100, seed: 0x42415245 },
		);
	});
});

describe("isWebSocketOriginAllowed self-host trust", () => {
	it("refuses a public host and origin that only agree with each other", () => {
		expect(isWebSocketOriginAllowed("http://evil.example/v1/events/ws", "http://evil.example")).toBe(false);
		expect(isWebSocketOriginAllowed("http://api.evil.example/v1/events/ws", "http://evil.example")).toBe(false);
	});

	it("accepts its own loopback and LAN hosts and the website sibling of a LAN api host", () => {
		expect(isWebSocketOriginAllowed("http://localhost:3030/v1/events/ws", "http://localhost:3030")).toBe(true);
		expect(isWebSocketOriginAllowed("http://192.168.1.20:3030/v1/events/ws", "http://192.168.1.20:3030")).toBe(true);
		expect(isWebSocketOriginAllowed("http://[fd00::5]:3030/v1/events/ws", "http://[fd00::5]:3030")).toBe(true);
		expect(isWebSocketOriginAllowed("http://api.reelvault.lan:3030/v1/events/ws", "http://reelvault.lan:3030")).toBe(true);
	});

	it("accepts its own host when the host name is configured and scheme and port match", () => {
		systemSettingsStore.setRuntimeValue("network.allowedHosts", ["media.example.com"]);

		expect(isWebSocketOriginAllowed("https://media.example.com:8443/v1/events/ws", "https://media.example.com:8443")).toBe(true);
		expect(isWebSocketOriginAllowed("http://media.example.com:3030/v1/events/ws", "https://media.example.com:8443")).toBe(false);
		expect(isWebSocketOriginAllowed("http://other.example.com:3030/v1/events/ws", "https://other.example.com:8443")).toBe(false);
	});

	it("refuses the same host on another port or scheme", () => {
		expect(isWebSocketOriginAllowed("http://localhost:3030/v1/events/ws", "http://localhost:3333")).toBe(false);
		expect(isWebSocketOriginAllowed("https://api.reelvault.lan:3030/v1/events/ws", "https://api.reelvault.lan:8443")).toBe(false);
		expect(isWebSocketOriginAllowed("http://api.reelvault.lan:3030/v1/events/ws", "https://api.reelvault.lan:3030")).toBe(false);
		expect(isWebSocketOriginAllowed("http://api.reelvault.lan:3030/v1/events/ws", "http://reelvault.lan:8443")).toBe(false);
	});
});

describe("websocket origin properties", () => {
	// LAN names: the page's own host is trusted only on loopback/local or configured hosts.
	const host = custom((random) => `${randomLabel(random)}.${randomLabel(random)}.lan`);

	it("the page's own host is accepted only with a matching scheme and port", () => {
		checkProperty(
			host,
			(value) => {
				expect(isWebSocketOriginAllowed(`http://${value}:3000`, `http://${value}:3000`)).toBe(true);
				expect(isWebSocketOriginAllowed(`https://${value}`, `https://${value}:443`)).toBe(true);
				expect(isWebSocketOriginAllowed(`http://${value}:3000`, `https://${value}:8080`)).toBe(false);
				expect(isWebSocketOriginAllowed(`https://${value}:443`, `http://${value}`)).toBe(false);
				expect(isWebSocketOriginAllowed(`http://${value}:3000`, `http://${value}:3001`)).toBe(false);
			},
			{ runs: 200, seed: 0x57534f48 },
		);
	});

	it("an api host accepts its website sibling only on the same scheme and port, and only that direction", () => {
		checkProperty(
			host,
			(value) => {
				expect(isWebSocketOriginAllowed(`http://api.${value}:3000`, `http://${value}:3000`)).toBe(true);
				expect(isWebSocketOriginAllowed(`https://api.${value}`, `https://${value}`)).toBe(true);
				expect(isWebSocketOriginAllowed(`http://api.${value}:3000`, `http://${value}:4000`)).toBe(false);
				expect(isWebSocketOriginAllowed(`http://api.${value}:3000`, `https://${value}:3000`)).toBe(false);
				expect(isWebSocketOriginAllowed(`http://${value}:3000`, `http://api.${value}:3000`)).toBe(false);
			},
			{ runs: 200, seed: 0x41504953 },
		);
	});

	it("another host is refused without an explicit rule", () => {
		checkProperty(
			custom((random) => ({
				request: `${randomLabel(random)}.${randomLabel(random)}.property.test`,
				other: `${randomLabel(random)}.${randomLabel(random)}.elsewhere.test`,
			})),
			({ request, other }) => {
				expect(isWebSocketOriginAllowed(`http://${request}:3000`, `http://${other}:3000`)).toBe(false);
			},
			{ runs: 200, seed: 0x4f544845 },
		);
	});

	it("a prefixed or suffixed host is not the same host", () => {
		checkProperty(
			host,
			(value) => {
				expect(isWebSocketOriginAllowed(`http://${value}:3000`, `http://evil.${value}:3000`)).toBe(false);
				expect(isWebSocketOriginAllowed(`http://${value}:3000`, `http://${value}.evil.test:3000`)).toBe(false);
				expect(isWebSocketOriginAllowed(`http://${value}:3000`, `http://${value}x:3000`)).toBe(false);
			},
			{ runs: 200, seed: 0x53554646 },
		);
	});

	it("native shells are accepted and non-http schemes are not", () => {
		checkProperty(
			custom((random) => ({
				request: host.generate(random),
				native:
					["tauri://localhost", "capacitor://localhost", "http://tauri.localhost", "https://pl.reelvault.mobile"][
						Math.floor(random() * 4)
					] ?? "tauri://localhost",
			})),
			({ request, native }) => {
				expect(isWebSocketOriginAllowed(`http://${request}:3000`, native)).toBe(true);
				expect(isWebSocketOriginAllowed(`http://${request}:3000`, `ftp://${request}`)).toBe(false);
				expect(isWebSocketOriginAllowed(`http://${request}:3000`, null)).toBe(false);
			},
			{ runs: 100, seed: 0x4e415449 },
		);
	});

	it("native shells with an explicit port are refused while the canonical origins are accepted", () => {
		for (const native of ["tauri://localhost", "http://tauri.localhost", "capacitor://localhost", "https://pl.reelvault.mobile"]) {
			expect(isWebSocketOriginAllowed("http://reelvault.lan:3000", native)).toBe(true);
		}
		for (const native of [
			"tauri://localhost:1234",
			"http://tauri.localhost:1234",
			"capacitor://localhost:1234",
			"https://pl.reelvault.mobile:8443",
		]) {
			expect(isWebSocketOriginAllowed("http://reelvault.lan:3000", native)).toBe(false);
		}
	});
});
