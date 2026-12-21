import { expect, test } from "bun:test";

import { bodyRoutes, MALFORMED_SCHEMA_BODIES, prepareMalformedInputSuite, sweep } from "./malformed-input.helper";

prepareMalformedInputSuite();

test("administrator routes never crash on a body that parses but fails validation", async () => {
	const findings: string[] = [];
	const adminBodyRoutes = bodyRoutes().filter((route) => route.template.startsWith("/v1/admin/"));

	for (const route of adminBodyRoutes) {
		for (const malformed of MALFORMED_SCHEMA_BODIES) {
			const response = await sweep(5000, route.method, route.path, { role: "admin", rawBody: malformed.rawBody });
			if (response === "timeout") {
				findings.push(`${route.method} ${route.template} [${malformed.name}] as admin: timed out`);
				continue;
			}
			if (response.status >= 500) {
				findings.push(`${route.method} ${route.template} [${malformed.name}] as admin -> ${response.status}`);
			}
		}
	}

	expect(findings).toEqual([]);
});

test("administrator profile routes return 404 for an unknown account", async () => {
	const userId = "00000000-0000-4000-8000-000000000000";

	const list = await sweep(5000, "GET", `/v1/admin/users/${userId}/profiles`, { role: "admin" });
	const create = await sweep(5000, "POST", `/v1/admin/users/${userId}/profiles`, { role: "admin", body: { name: "Ghost" } });

	expect(list).not.toBe("timeout");
	expect(create).not.toBe("timeout");
	if (list === "timeout" || create === "timeout") return;
	expect(list.status).toBe(404);
	expect(create.status).toBe(404);
});
