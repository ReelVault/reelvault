import { describe, expect, test } from "bun:test";
import { createHttpApp } from "./http-app.factory";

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
