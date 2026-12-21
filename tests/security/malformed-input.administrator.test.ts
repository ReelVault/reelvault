import { expect, test } from "bun:test";

import { bodyRoutes, MALFORMED_PARSER_BODIES, prepareMalformedInputSuite, sweep } from "./malformed-input.helper";

prepareMalformedInputSuite();

test("administrator routes never crash on a malformed body the parser rejects", async () => {
	const findings: string[] = [];
	const adminBodyRoutes = bodyRoutes().filter((route) => route.template.startsWith("/v1/admin/"));

	for (const route of adminBodyRoutes) {
		for (const malformed of MALFORMED_PARSER_BODIES) {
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
