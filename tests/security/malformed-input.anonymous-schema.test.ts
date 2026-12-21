import { expect, test } from "bun:test";

import { MALFORMED_SCHEMA_BODIES, prepareMalformedInputSuite, sweepAnonymous } from "./malformed-input.helper";

prepareMalformedInputSuite();

test("no route crashes on a body that parses but fails validation, and anonymous callers never succeed", async () => {
	expect(await sweepAnonymous(MALFORMED_SCHEMA_BODIES)).toEqual([]);
});
