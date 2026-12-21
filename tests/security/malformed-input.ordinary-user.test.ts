import { expect, test } from "bun:test";

import { bodyRoutes, MALFORMED_BODIES, prepareMalformedInputSuite, sweep } from "./malformed-input.helper";

prepareMalformedInputSuite();

test("administrator routes refuse malformed bodies from an ordinary user without a server error", async () => {
	const findings: string[] = [];
	const adminBodyRoutes = bodyRoutes().filter((route) => route.template.startsWith("/v1/admin/"));

	for (const route of adminBodyRoutes) {
		for (const malformed of MALFORMED_BODIES) {
			const response = await sweep(5000, route.method, route.path, { role: "user", rawBody: malformed.rawBody });
			if (response === "timeout") {
				findings.push(`${route.method} ${route.template} [${malformed.name}] as user: timed out`);
				continue;
			}
			// Validation (400) runs before the administrator guard (403); both are refusals, anything else is a finding.
			if (![400, 403, 413, 429].includes(response.status)) {
				findings.push(`${route.method} ${route.template} [${malformed.name}] as user -> ${response.status}`);
			}
		}
	}

	expect(findings).toEqual([]);
});
