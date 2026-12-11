import { describe, expect, test } from "bun:test";
import { assertWebSocketRequestOrigin } from "./auth-origin.guard";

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
		expect(assertWebSocketRequestOrigin(upgrade({ origin: "capacitor://localhost" }))).toBeUndefined();
		expect(assertWebSocketRequestOrigin(upgrade({ origin: "https://pl.reelvault.mobile" }))).toBeUndefined();
	});

	test("accepts an origin-less upgrade from a non-browser client", () => {
		expect(assertWebSocketRequestOrigin(upgrade())).toBeUndefined();
	});
});
