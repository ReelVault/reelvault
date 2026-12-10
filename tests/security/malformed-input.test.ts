import { expect, test } from "bun:test";
import {
	ANONYMOUS_BY_DESIGN,
	ANONYMOUS_REFUSALS,
	bodyRoutes,
	isJsonError,
	MALFORMED_BODIES,
	prepareMalformedInputSuite,
	sweep,
} from "./malformed-input.helper";

prepareMalformedInputSuite();

test("no route crashes on a malformed body, and anonymous callers never succeed", async () => {
	const findings: string[] = [];

	for (const route of bodyRoutes()) {
		for (const malformed of MALFORMED_BODIES) {
			const response = await sweep(5000, route.method, route.path, { rawBody: malformed.rawBody });
			if (response === "timeout") {
				findings.push(`${route.method} ${route.template} [${malformed.name}] anonymous: timed out`);
				continue;
			}
			const text = await response.text();
			if (ANONYMOUS_BY_DESIGN.has(`${route.method} ${route.template}`)) {
				if (response.status >= 500) findings.push(`${route.method} ${route.template} [${malformed.name}] anonymous -> ${response.status}`);
			} else if (!ANONYMOUS_REFUSALS.has(response.status)) {
				findings.push(`${route.method} ${route.template} [${malformed.name}] anonymous -> ${response.status} ${text.slice(0, 140)}`);
			} else if (!isJsonError(response, text) && response.status !== 405) {
				findings.push(`${route.method} ${route.template} [${malformed.name}] anonymous error without JSON envelope -> ${response.status}`);
			}
		}
	}

	expect(findings).toEqual([]);
});
