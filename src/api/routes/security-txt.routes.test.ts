import { describe, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { SECURITY_TXT_PATH, securityTxtRoutes } from "./security-txt.routes";

const EXPIRES_LINE_PATTERN = /^Expires: (.+)$/m;

describe("security.txt", () => {
	test("answers the standard security contact path with the reporting policy", async () => {
		const app = new Elysia().use(securityTxtRoutes);
		const response = await app.handle(new Request(`http://localhost${SECURITY_TXT_PATH}`));

		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
		const body = await response.text();
		expect(body).toContain("Contact: https://github.com/ReelVault/reelvault/security/advisories/new");
		expect(body).toContain("Policy: https://github.com/ReelVault/.github/blob/main/SECURITY.md");
		expect(EXPIRES_LINE_PATTERN.exec(body)?.[1]).toBe("2027-06-18T00:00:00.000Z");
	});
});
