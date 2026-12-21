import { expect, test } from "bun:test";

import { MALFORMED_PARSER_BODIES, prepareMalformedInputSuite, sweepAnonymous } from "./malformed-input.helper";

prepareMalformedInputSuite();

test("no route crashes on a body the parser rejects, and anonymous callers never succeed", async () => {
	expect(await sweepAnonymous(MALFORMED_PARSER_BODIES)).toEqual([]);
});
