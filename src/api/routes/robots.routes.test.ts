import { describe, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { robotsRoutes } from "./robots.routes";

describe("robots.txt", () => {
	test("disallows every crawler at the server root", async () => {
		const app = new Elysia().use(robotsRoutes);
		const response = await app.handle(new Request("http://localhost/robots.txt"));

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
		expect(await response.text()).toBe("User-agent: *\nDisallow: /\n");
	});
});
