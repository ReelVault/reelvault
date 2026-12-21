import { afterAll, expect, test } from "bun:test";

import { apiRouter } from "@/api/routes/api.routes";

import { installSessionStub, prepareSecuritySuite, send } from "./security.helper";

/**
 * The real `/v1/events/ws` upgrade path must refuse a socket that a browser
 * opened from another site: SameSite alone does not stop a cross-site page from
 * opening a socket, and the cookie would still be attached. Only the session
 * lookup is stubbed; the router, origin trust and guards are the real ones.
 */

prepareSecuritySuite();
const sessionStub = installSessionStub();
afterAll(() => sessionStub.restore());

function handshake(headers: Record<string, string>) {
	return send("GET", "/v1/events/ws", { role: "user", headers: { upgrade: "websocket", ...headers } });
}

function handshakeHost(host: string, headers: Record<string, string>) {
	return apiRouter.handle(
		new Request(`https://${host}/v1/events/ws`, {
			headers: { upgrade: "websocket", cookie: "better-auth.session_token=user-token", ...headers },
		}),
	);
}

test("a cross-site websocket handshake is refused before the socket opens", async () => {
	const response = await handshake({ origin: "http://localhost:3000", "sec-fetch-site": "cross-site" });

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "auth.origin_denied" });
});

test("a websocket handshake from an untrusted origin is refused", async () => {
	const response = await handshake({ origin: "https://evil.example" });

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "auth.origin_denied" });
});

test("a different LAN origin is refused even with a same-site fetch header", async () => {
	const response = await handshakeHost("api.reelvault.lan", {
		origin: "https://evil.lan",
		"sec-fetch-site": "same-site",
	});

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "auth.origin_denied" });
});

test("another port on the same host cannot open an authenticated websocket", async () => {
	const response = await handshakeHost("api.reelvault.lan", {
		origin: "https://api.reelvault.lan:8443",
		"sec-fetch-site": "same-site",
	});

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "auth.origin_denied" });
});
