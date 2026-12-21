import { expect, test } from "bun:test";

import { prepareMalformedInputSuite, QUERY_STRINGS, sweep } from "./malformed-input.helper";
import { listApiRoutes } from "./security.helper";

prepareMalformedInputSuite();

test("query strings with hostile values never crash a read route", async () => {
	const findings: string[] = [];
	const readRoutes = listApiRoutes().filter(
		(route) => route.method === "GET" && !route.template.includes("/events") && !route.template.includes("/stream"),
	);

	for (const route of readRoutes) {
		for (const query of QUERY_STRINGS) {
			const response = await sweep(5000, route.method, `${route.path}${query}`, { role: "user" });
			if (response === "timeout") {
				findings.push(`GET ${route.template}${query} as user: timed out`);
				continue;
			}
			const reportedHealth = route.template.startsWith("/v1/health") && response.status === 503;
			if (response.status >= 500 && !reportedHealth) {
				findings.push(`GET ${route.template}${query} as user -> ${response.status}`);
			}
		}
	}

	expect(findings).toEqual([]);
});
