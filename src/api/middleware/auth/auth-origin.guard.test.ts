import { afterEach, describe, expect, test } from "bun:test";

import { serverConfig } from "@/config/server/server.config";

import { assertAuthRequestOrigin, assertWebSocketRequestOrigin } from "./auth-origin.guard";

function upgrade(headers: Record<string, string> = {}, url = "http://localhost:3000/v1/events/ws"): Request {
	return new Request(url, {
		headers: { upgrade: "websocket", ...headers },
	});
}

describe("websocket upgrade origin", () => {
	test("refuses a cross-site upgrade even when the origin is otherwise trusted", () => {
		const request = upgrade({ origin: "http://localhost:3000", "sec-fetch-site": "cross-site" });

		expect(() => assertWebSocketRequestOrigin(request)).toThrow(
			expect.objectContaining({ category: "forbidden", code: "auth.origin_denied" }),
		);
	});

	test("refuses an upgrade whose origin is not in the trust list", () => {
		const request = upgrade({ origin: "https://evil.example", "sec-fetch-site": "same-site" });

		expect(() => assertWebSocketRequestOrigin(request)).toThrow(
			expect.objectContaining({ category: "forbidden", code: "auth.origin_denied" }),
		);
	});

	test("refuses another LAN origin even with a same-site fetch header", () => {
		const request = upgrade({ origin: "https://evil.lan", "sec-fetch-site": "same-site" }, "https://api.reelvault.lan/v1/events/ws");

		expect(() => assertWebSocketRequestOrigin(request)).toThrow(
			expect.objectContaining({ category: "forbidden", code: "auth.origin_denied" }),
		);
	});

	test("accepts a browser origin naming the same host", () => {
		const request = upgrade(
			{ origin: "https://api.reelvault.lan", "sec-fetch-site": "same-origin" },
			"https://api.reelvault.lan/v1/events/ws",
		);

		expect(assertWebSocketRequestOrigin(request)).toBeUndefined();
	});

	test("refuses the same host on another port or scheme", () => {
		for (const origin of ["https://api.reelvault.lan:8443", "http://api.reelvault.lan"]) {
			const request = upgrade({ origin, "sec-fetch-site": "same-site" }, "https://api.reelvault.lan/v1/events/ws");

			expect(() => assertWebSocketRequestOrigin(request)).toThrow(
				expect.objectContaining({ category: "forbidden", code: "auth.origin_denied" }),
			);
		}
	});

	test("accepts the website origin when the API is on an api. sibling", () => {
		const request = upgrade({ origin: "https://reelvault.lan", "sec-fetch-site": "same-site" }, "https://api.reelvault.lan/v1/events/ws");

		expect(assertWebSocketRequestOrigin(request)).toBeUndefined();
	});

	test("accepts a same-site browser origin", () => {
		const request = upgrade({ origin: "http://localhost:3000", "sec-fetch-site": "same-origin" });

		expect(assertWebSocketRequestOrigin(request)).toBeUndefined();
	});

	test("accepts native shell origins", () => {
		expect(assertWebSocketRequestOrigin(upgrade({ origin: "tauri://localhost" }))).toBeUndefined();
		expect(assertWebSocketRequestOrigin(upgrade({ origin: "http://tauri.localhost" }))).toBeUndefined();
		expect(assertWebSocketRequestOrigin(upgrade({ origin: "capacitor://localhost" }))).toBeUndefined();
		expect(assertWebSocketRequestOrigin(upgrade({ origin: "https://pl.reelvault.mobile" }))).toBeUndefined();
	});

	test("refuses native shell origins with an explicit port", () => {
		for (const origin of [
			"tauri://localhost:1234",
			"http://tauri.localhost:1234",
			"capacitor://localhost:1234",
			"https://pl.reelvault.mobile:8443",
		]) {
			expect(() => assertWebSocketRequestOrigin(upgrade({ origin }))).toThrow(
				expect.objectContaining({ category: "forbidden", code: "auth.origin_denied" }),
			);
		}
	});

	test("accepts an origin-less upgrade from a non-browser client", () => {
		expect(assertWebSocketRequestOrigin(upgrade())).toBeUndefined();
	});
});

describe("websocket upgrade origin behind a TLS proxy", () => {
	const originalTrustedProxyCount = serverConfig.network.trustedProxyCount;

	afterEach(() => {
		serverConfig.network.trustedProxyCount = originalTrustedProxyCount;
	});

	function proxiedUpgrade(input: { origin: string; forwardedProto: string; url: string; fetchSite?: string }): Request {
		return upgrade(
			{
				origin: input.origin,
				"x-forwarded-proto": input.forwardedProto,
				"sec-fetch-site": input.fetchSite ?? "same-origin",
			},
			input.url,
		);
	}

	test("accepts a same-host https origin when a trusted proxy attests TLS", () => {
		serverConfig.network.trustedProxyCount = 1;

		expect(
			assertWebSocketRequestOrigin(
				proxiedUpgrade({
					origin: "https://api.reelvault.lan",
					forwardedProto: "https",
					url: "http://api.reelvault.lan/v1/events/ws",
				}),
			),
		).toBeUndefined();
	});

	test("accepts the api sibling https origin when a trusted proxy attests TLS", () => {
		serverConfig.network.trustedProxyCount = 1;

		expect(
			assertWebSocketRequestOrigin(
				proxiedUpgrade({
					origin: "https://reelvault.lan",
					forwardedProto: "https",
					url: "http://api.reelvault.lan/v1/events/ws",
					fetchSite: "same-site",
				}),
			),
		).toBeUndefined();
	});

	test("matches the forwarded https port for same-host and api sibling origins", () => {
		serverConfig.network.trustedProxyCount = 1;

		expect(
			assertWebSocketRequestOrigin(
				proxiedUpgrade({
					origin: "https://api.reelvault.lan:3030",
					forwardedProto: "https",
					url: "http://api.reelvault.lan:3030/v1/events/ws",
				}),
			),
		).toBeUndefined();
		expect(
			assertWebSocketRequestOrigin(
				proxiedUpgrade({
					origin: "https://reelvault.lan:3030",
					forwardedProto: "https",
					url: "http://api.reelvault.lan:3030/v1/events/ws",
					fetchSite: "same-site",
				}),
			),
		).toBeUndefined();
	});

	test("refuses a forwarded https origin when no proxy is trusted", () => {
		serverConfig.network.trustedProxyCount = 0;

		expect(() =>
			assertWebSocketRequestOrigin(
				proxiedUpgrade({
					origin: "https://api.reelvault.lan",
					forwardedProto: "https",
					url: "http://api.reelvault.lan/v1/events/ws",
				}),
			),
		).toThrow(expect.objectContaining({ category: "forbidden", code: "auth.origin_denied" }));
	});

	test("refuses an https origin when the trusted proxy attests plain http", () => {
		serverConfig.network.trustedProxyCount = 1;

		expect(() =>
			assertWebSocketRequestOrigin(
				proxiedUpgrade({
					origin: "https://api.reelvault.lan",
					forwardedProto: "http",
					url: "http://api.reelvault.lan/v1/events/ws",
				}),
			),
		).toThrow(expect.objectContaining({ category: "forbidden", code: "auth.origin_denied" }));
	});

	test("refuses an http origin even when the trusted proxy attests https", () => {
		serverConfig.network.trustedProxyCount = 1;

		expect(() =>
			assertWebSocketRequestOrigin(
				proxiedUpgrade({
					origin: "http://api.reelvault.lan",
					forwardedProto: "https",
					url: "http://api.reelvault.lan/v1/events/ws",
				}),
			),
		).toThrow(expect.objectContaining({ category: "forbidden", code: "auth.origin_denied" }));
	});
});

function stateChanging(headers: Record<string, string> = {}, url = "http://localhost:3030/v1/auth/login"): Request {
	return new Request(url, { method: "POST", headers });
}

describe("state-changing auth origin guard", () => {
	test("accepts a trusted origin", () => {
		expect(assertAuthRequestOrigin(stateChanging({ origin: "http://localhost:3030" }))).toBeUndefined();
	});

	test("refuses a foreign origin", () => {
		expect(() => assertAuthRequestOrigin(stateChanging({ origin: "https://evil.example" }))).toThrow(
			expect.objectContaining({ category: "forbidden", code: "auth.origin_denied" }),
		);
	});

	test("ignores safe methods", () => {
		const request = new Request("http://localhost:3030/v1/auth/session", { headers: { origin: "https://evil.example" } });
		expect(assertAuthRequestOrigin(request)).toBeUndefined();
	});

	test("refuses an origin-less form post that no browser marker proves came from JS", () => {
		const request = stateChanging({ "content-type": "application/x-www-form-urlencoded" });

		expect(() => assertAuthRequestOrigin(request)).toThrow(expect.objectContaining({ category: "forbidden", code: "auth.origin_denied" }));
	});

	test("refuses an origin-less request with no non-simple header", () => {
		expect(() => assertAuthRequestOrigin(stateChanging({ accept: "application/json" }))).toThrow(
			expect.objectContaining({ category: "forbidden", code: "auth.origin_denied" }),
		);
	});

	test("accepts an origin-less JSON request and a custom-header request", () => {
		expect(assertAuthRequestOrigin(stateChanging({ "content-type": "application/json" }))).toBeUndefined();
		expect(assertAuthRequestOrigin(stateChanging({ "x-requested-with": "XMLHttpRequest" }))).toBeUndefined();
		expect(assertAuthRequestOrigin(stateChanging({ "x-client-shell": "native" }))).toBeUndefined();
	});

	test("refuses a cross-site fetch header even with JSON content and without an Origin", () => {
		const request = stateChanging({
			"content-type": "application/json",
			"sec-fetch-site": "cross-site",
		});

		expect(() => assertAuthRequestOrigin(request)).toThrow(expect.objectContaining({ category: "forbidden", code: "auth.origin_denied" }));
	});

	test("accepts a same-origin fetch marker and a user-navigation none marker without a custom header", () => {
		expect(assertAuthRequestOrigin(stateChanging({ "sec-fetch-site": "same-origin" }))).toBeUndefined();
		expect(assertAuthRequestOrigin(stateChanging({ "sec-fetch-site": "none" }))).toBeUndefined();
	});

	test("does not count a proxy-added forwarded header as proof against a form post", () => {
		const request = stateChanging({
			"content-type": "application/x-www-form-urlencoded",
			"x-forwarded-for": "203.0.113.5",
			"x-request-id": "proxied-1",
		});

		expect(() => assertAuthRequestOrigin(request)).toThrow(expect.objectContaining({ category: "forbidden", code: "auth.origin_denied" }));
	});
});
