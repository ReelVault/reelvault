import { afterEach, describe, expect, test } from "bun:test";
import { systemSettingsStore } from "@/config/system-settings.store";
import { createHttpApp } from "./http-app.factory";

afterEach(() => systemSettingsStore.clearRuntimeValues());

function preflight(requestedHeaders: string): Promise<Response> {
	return createHttpApp().handle(
		new Request("http://localhost:3030/v1/auth/register", {
			method: "OPTIONS",
			headers: {
				origin: "http://localhost:5173",
				"access-control-request-method": "POST",
				"access-control-request-headers": requestedHeaders,
			},
		}),
	);
}

describe("cross-origin preflight", () => {
	test("allows the registration invite header from a trusted origin", async () => {
		const response = await preflight("content-type, x-registration-invite");

		expect(response.status).toBe(204);
		expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
		expect(response.headers.get("access-control-allow-headers")?.split(", ")).toContain("x-registration-invite");
	});
});

describe("cast receiver access", () => {
	function preflightFrom(path: string): Promise<Response> {
		return createHttpApp().handle(
			new Request(`http://localhost:3030${path}`, {
				method: "OPTIONS",
				headers: { origin: "https://receiver.example", "access-control-request-method": "GET" },
			}),
		);
	}

	test("lets a cast receiver on any origin read a cast stream but no other route", async () => {
		const cast = await preflightFrom("/v1/playback-sessions/session-1/cast/link-1/playlist");
		const other = await preflightFrom("/v1/playback-sessions/session-1/playlist");

		expect(cast.headers.get("access-control-allow-origin")).toBe("https://receiver.example");
		expect(other.headers.get("access-control-allow-origin")).toBeNull();
	});
});

describe("host allow-list in the full stack", () => {
	test("refuses a foreign Host header with 421 before the router answers", async () => {
		systemSettingsStore.setRuntimeValue("network.allowedHosts", ["nas.lan"]);

		const response = await createHttpApp().handle(
			new Request("http://localhost:3030/v1/setup/status", { headers: { host: "rebind.example.org:3030" } }),
		);

		expect(response.status).toBe(421);
		expect(await response.json()).toMatchObject({ code: "network.host_not_allowed" });
	});
});
