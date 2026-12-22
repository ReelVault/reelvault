import { expect, test } from "bun:test";

import packageJson from "../package.json";
import { BENCHKIT_VERSION } from "./version.constants";

test("the reported version matches package.json", () => {
	expect(BENCHKIT_VERSION).toBe(packageJson.version);
});
