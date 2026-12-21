import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { serverConfig } from "@/config/server/server.config";
import { CLIENT_IP_HEADER } from "@/utils/http/client-ip.utils";

import { clientIpMiddleware } from "./client-ip.middleware";

// One trusted proxy makes the attested X-Forwarded-For hop resolvable without
// a socket peer, so the stamped value is observable through `app.handle`.
const originalTrustedProxyCount = serverConfig.network.trustedProxyCount;

beforeEach(() => {
	serverConfig.network.trustedProxyCount = 1;
});

afterEach(() => {
	serverConfig.network.trustedProxyCount = originalTrustedProxyCount;
});

const PEER_ADDRESS = "10.0.0.1";

// `app.handle` has no listening socket, so the app is handed the peer a real
// listener would report; without one no forwarded chain is trusted.
function echoApp(paths: string[], peerAddress: string = PEER_ADDRESS): Elysia {
	const app = new Elysia().use(clientIpMiddleware);
	Object.defineProperty(app, "server", { value: { requestIP: () => ({ address: peerAddress }) }, configurable: true });
	for (const path of paths) {
		app.all(path, ({ request }) => request.headers.get(CLIENT_IP_HEADER) ?? "none");
	}

	return app;
}

function stampedRequest(method: string, path: string, forwardedFor: string): Request {
	return new Request(`http://localhost${path}`, {
		method,
		headers: { [CLIENT_IP_HEADER]: "9.9.9.9", "x-forwarded-for": forwardedFor },
	});
}

describe("clientIpMiddleware", () => {
	test("strips a client-supplied trusted header instead of honouring it", async () => {
		const app = new Elysia().use(clientIpMiddleware).get("/ip", ({ request }) => request.headers.get(CLIENT_IP_HEADER) ?? "none");

		const response = await app.handle(new Request("http://localhost/ip", { headers: { [CLIENT_IP_HEADER]: "1.2.3.4" } }));

		// No socket in app.handle, so nothing trustworthy can be stamped either.
		expect(await response.text()).toBe("none");
	});

	test.each([
		["a login POST", "POST", "/v1/auth/login", "203.0.113.9", "203.0.113.9"],
		["a login POST behind an IPv6 hop", "POST", "/v1/auth/login", "2001:db8:1:2::5", "2001:db8:1:2::5"],
		["a two-factor verify POST", "POST", "/v1/auth/two-factor/verify", "203.0.113.9", "203.0.113.9"],
		["a quick-connect check POST", "POST", "/v1/auth/quick-connect/check", "203.0.113.9", "203.0.113.9"],
		["a first-run setup POST", "POST", "/v1/setup", "203.0.113.9", "203.0.113.9"],
		["a playback session create POST", "POST", "/v1/playback-sessions", "203.0.113.9", "203.0.113.9"],
		["an audit-writing admin POST", "POST", "/v1/admin/settings/announcement", "203.0.113.9", "203.0.113.9"],
	])("stamps the attested address on %s", async (_label, method, path, forwardedFor, expected) => {
		const app = echoApp([path]);

		const response = await app.handle(stampedRequest(method, path, forwardedFor));

		expect(await response.text()).toBe(expected);
	});

	test("keeps the peer address when a public peer sends a forged forwarded chain", async () => {
		const app = echoApp(["/v1/auth/login"], "198.51.100.7");

		const response = await app.handle(stampedRequest("POST", "/v1/auth/login", "127.0.0.1"));

		expect(await response.text()).toBe("198.51.100.7");
	});

	test.each([
		["an image asset GET", "GET", "/v1/images/poster"],
		["an image asset DELETE", "DELETE", "/v1/images/poster"],
		["a health GET", "GET", "/v1/health/live"],
		["a playback segment GET", "GET", "/v1/playback-sessions/s1/segments/12"],
		["a plugin UI asset GET", "GET", "/v1/plugins/ui/example/index.js"],
		["a page load GET", "GET", "/dashboard"],
		["a login OPTIONS", "OPTIONS", "/v1/auth/login"],
	])("does not stamp the client address on %s and strips a client-supplied one", async (_label, method, path) => {
		const app = echoApp([path]);

		const response = await app.handle(stampedRequest(method, path, "203.0.113.9"));

		expect(await response.text()).toBe("none");
	});
});
