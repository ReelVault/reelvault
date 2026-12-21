import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { env } from "@/config/env.config";
import { systemSettingsStore } from "@/config/system-settings.store";

import { getCookieDomainFromOrigin, rewriteCookieDomain } from "./cookie-domain.utils";

const originalCookieDomain = env.APP_COOKIE_DOMAIN;

// The LAN and .lan origins below are trusted only while the local network setting is on.
// Sharing a cookie across subdomains is off by default; tests that need it turn it on.
beforeEach(() => {
	systemSettingsStore.setRuntimeValue("network.trustLocalNetworks", true);
	systemSettingsStore.setRuntimeValue("network.shareCookiesAcrossSubdomains", false);
});

afterEach(() => {
	env.APP_COOKIE_DOMAIN = originalCookieDomain;
	systemSettingsStore.clearRuntimeValues();
});

function responseWithCookies(cookies: string[], status = 200): Response {
	const headers = new Headers();
	headers.set("content-type", "text/plain");
	for (const cookie of cookies) headers.append("set-cookie", cookie);

	return new Response("body", { status, headers });
}

function cookiesOf(response: Response): string[] {
	return response.headers.getSetCookie();
}

function enableSharing(): void {
	systemSettingsStore.setRuntimeValue("network.shareCookiesAcrossSubdomains", true);
}

describe("getCookieDomainFromOrigin", () => {
	test("keeps a trusted origin host-only while subdomain sharing is off", () => {
		expect(getCookieDomainFromOrigin("https://rv.lan")).toBeUndefined();
	});

	test("does not scope a .lan origin while the local network setting is off", () => {
		enableSharing();
		systemSettingsStore.setRuntimeValue("network.trustLocalNetworks", false);

		expect(getCookieDomainFromOrigin("https://rv.lan")).toBeUndefined();
	});

	test("scopes a same-origin LAN name while the local network setting is off", () => {
		enableSharing();
		systemSettingsStore.setRuntimeValue("network.trustLocalNetworks", false);

		expect(getCookieDomainFromOrigin("https://app.rv.lan:3030", "app.rv.lan:3030")).toBe(".app.rv.lan");
	});

	test("scopes a trusted .lan origin to its hostname when sharing is on", () => {
		enableSharing();

		expect(getCookieDomainFromOrigin("https://rv.lan")).toBe(".rv.lan");
	});

	test("scopes a trusted nested .lan hostname when sharing is on", () => {
		enableSharing();

		expect(getCookieDomainFromOrigin("https://api.rv.lan:8443")).toBe(".api.rv.lan");
	});

	test("scopes to the shared suffix when the UI runs on a sibling subdomain of the API", () => {
		enableSharing();

		expect(getCookieDomainFromOrigin("https://app.rv.lan", "api.rv.lan:3030")).toBe(".rv.lan");
	});

	test("scopes to the API host when the UI runs below it", () => {
		enableSharing();

		expect(getCookieDomainFromOrigin("https://app.rv.lan", "rv.lan")).toBe(".rv.lan");
	});

	test("refuses a domain when origin and request host share only a top-level label", () => {
		enableSharing();

		expect(getCookieDomainFromOrigin("https://app.rv.lan", "api.other.lan")).toBeUndefined();
	});

	test("refuses a domain when the request host is a raw IP address", () => {
		enableSharing();

		expect(getCookieDomainFromOrigin("https://rv.lan", "192.168.0.42:3030")).toBeUndefined();
	});

	test("does not treat a hostname that merely starts with an IPv4 address as a raw IP", () => {
		enableSharing();

		expect(getCookieDomainFromOrigin("https://1.2.3.4.lan")).toBe(".1.2.3.4.lan");
	});

	test("returns undefined for missing, malformed and untrusted origins when sharing is on", () => {
		enableSharing();

		expect(getCookieDomainFromOrigin(null)).toBeUndefined();
		expect(getCookieDomainFromOrigin(undefined)).toBeUndefined();
		expect(getCookieDomainFromOrigin("not a url")).toBeUndefined();
		expect(getCookieDomainFromOrigin("https://evil.example")).toBeUndefined();
	});

	test("returns undefined for loopback and raw IPv4 origins when sharing is on", () => {
		enableSharing();

		expect(getCookieDomainFromOrigin("http://localhost:3000")).toBeUndefined();
		expect(getCookieDomainFromOrigin("https://127.0.0.1")).toBeUndefined();
		expect(getCookieDomainFromOrigin("http://192.168.0.42:3000")).toBeUndefined();
	});

	test("uses APP_COOKIE_DOMAIN as an explicit override while sharing is off", () => {
		env.APP_COOKIE_DOMAIN = ".override.example";

		expect(getCookieDomainFromOrigin("https://evil.example")).toBe(".override.example");
		expect(getCookieDomainFromOrigin(null)).toBe(".override.example");
	});

	test("refuses a malformed APP_COOKIE_DOMAIN override instead of using it in Set-Cookie", () => {
		for (const malformed of [
			".override.example; Path=/",
			".override.example\r\nX-Injected: 1",
			"https://override.example",
			".override.example:3030",
		]) {
			env.APP_COOKIE_DOMAIN = malformed;
			const response = responseWithCookies(["session=abc; Path=/"]);

			expect(getCookieDomainFromOrigin("https://evil.example")).toBeUndefined();
			expect(cookiesOf(rewriteCookieDomain(response, "https://evil.example"))).toEqual(["session=abc; Path=/"]);
		}
	});
});

describe("rewriteCookieDomain", () => {
	test("leaves cookies host-only for a trusted origin while sharing is off", () => {
		const response = responseWithCookies(["session=abc; Path=/; HttpOnly", "refresh=def; Path=/; HttpOnly"], 201);

		const rewritten = rewriteCookieDomain(response, "https://rv.lan");

		expect(rewritten.status).toBe(201);
		expect(cookiesOf(rewritten)).toEqual(["session=abc; Path=/; HttpOnly", "refresh=def; Path=/; HttpOnly"]);
	});

	test("adds the derived domain to every Set-Cookie header when sharing is on", () => {
		enableSharing();
		const response = responseWithCookies(["session=abc; Path=/; HttpOnly", "refresh=def; Path=/; HttpOnly"], 201);

		const rewritten = rewriteCookieDomain(response, "https://rv.lan");

		expect(rewritten.status).toBe(201);
		expect(cookiesOf(rewritten)).toEqual([
			"session=abc; Path=/; HttpOnly; Domain=.rv.lan",
			"refresh=def; Path=/; HttpOnly; Domain=.rv.lan",
		]);
	});

	test("adds the shared domain derived from the Origin and the request host", () => {
		enableSharing();
		const response = responseWithCookies(["session=abc; Path=/"]);

		const rewritten = rewriteCookieDomain(response, "https://app.rv.lan", "api.rv.lan");

		expect(cookiesOf(rewritten)).toEqual(["session=abc; Path=/; Domain=.rv.lan"]);
	});

	test("keeps a cookie that already has a domain attribute when sharing is on", () => {
		enableSharing();
		const response = responseWithCookies(["session=abc; Domain=.existing.lan; Path=/"]);

		const rewritten = rewriteCookieDomain(response, "https://rv.lan");

		expect(cookiesOf(rewritten)).toEqual(["session=abc; Domain=.existing.lan; Path=/"]);
	});

	test("keeps a domain attribute written without whitespace after the separator", () => {
		enableSharing();
		const response = responseWithCookies(["session=abc;Domain=.existing.lan; Path=/"]);

		const rewritten = rewriteCookieDomain(response, "https://rv.lan");

		expect(cookiesOf(rewritten)).toEqual(["session=abc;Domain=.existing.lan; Path=/"]);
	});

	test("recognises the domain attribute case-insensitively when sharing is on", () => {
		enableSharing();
		const response = responseWithCookies(["session=abc; dOmAiN=.existing.lan; Path=/"]);

		const rewritten = rewriteCookieDomain(response, "https://rv.lan");

		expect(cookiesOf(rewritten)).toEqual(["session=abc; dOmAiN=.existing.lan; Path=/"]);
	});

	test("does not treat a lookalike attribute as an existing domain when sharing is on", () => {
		enableSharing();
		const response = responseWithCookies(["session=abc; X-Domain=.lookalike.lan; Path=/"]);

		const rewritten = rewriteCookieDomain(response, "https://rv.lan");

		expect(cookiesOf(rewritten)).toEqual(["session=abc; X-Domain=.lookalike.lan; Path=/; Domain=.rv.lan"]);
	});

	test("leaves a response without cookies unchanged when sharing is on", () => {
		enableSharing();
		const response = responseWithCookies([]);

		const rewritten = rewriteCookieDomain(response, "https://rv.lan");

		expect(rewritten).toBe(response);
		expect(cookiesOf(rewritten)).toEqual([]);
	});

	test("leaves cookies unchanged for an untrusted origin when sharing is on", () => {
		enableSharing();
		const response = responseWithCookies(["session=abc; Path=/"]);

		expect(cookiesOf(rewriteCookieDomain(response, "https://evil.example"))).toEqual(["session=abc; Path=/"]);
	});

	test("leaves cookies unchanged when the origin has no cookie domain", () => {
		enableSharing();
		const response = responseWithCookies(["session=abc; Path=/"]);

		expect(cookiesOf(rewriteCookieDomain(response, "http://localhost:3000"))).toEqual(["session=abc; Path=/"]);
		expect(cookiesOf(rewriteCookieDomain(response, "http://192.168.0.42:3000"))).toEqual(["session=abc; Path=/"]);
	});

	test("uses the explicit APP_COOKIE_DOMAIN override for an untrusted origin", () => {
		env.APP_COOKIE_DOMAIN = ".override.example";
		const response = responseWithCookies(["session=abc; Path=/"]);

		const rewritten = rewriteCookieDomain(response, "https://evil.example");

		expect(cookiesOf(rewritten)).toEqual(["session=abc; Path=/; Domain=.override.example"]);
	});
});
