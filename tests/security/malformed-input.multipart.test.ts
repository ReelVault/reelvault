import { expect, test } from "bun:test";

import { MALFORMED_MULTIPART_BODIES, prepareMalformedInputSuite, sweepAnonymous } from "./malformed-input.helper";

prepareMalformedInputSuite();

test("no route crashes on a malformed multipart body, and anonymous callers never succeed", async () => {
	expect(await sweepAnonymous(MALFORMED_MULTIPART_BODIES)).toEqual([]);
});
