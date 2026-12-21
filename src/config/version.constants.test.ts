import { describe, expect, test } from "bun:test";

import { API_CONTRACT_VERSION as SDK_API_CONTRACT_VERSION } from "@reelvault/sdk/common";

import { isNewerVersion } from "@/utils/release/semver.utils";

import { API_CONTRACT_VERSION, contractVersionOf, OLDEST_SERVED_API_CONTRACT } from "./version.constants";

/**
 * The current contract is the SDK's literal, never derived from this package's version:
 * until the 1.7.0 release bump the server package is still 1.6.1 while the contract is 1.7.0.
 * Release step, after the package bump: enable `contractVersionOf(pkg.version) === API_CONTRACT_VERSION`
 * here (the release-time `scripts/check-release-alignment.ts` gate already enforces it on the tag).
 */
const CONTRACT_VERSION_PATTERN = /^\d+\.\d+\.0$/;

describe("API contract version", () => {
	test("the server speaks the SDK's current contract, 1.7.0", () => {
		expect(API_CONTRACT_VERSION).toBe("1.7.0");
		expect(API_CONTRACT_VERSION).toBe(SDK_API_CONTRACT_VERSION);
		expect(API_CONTRACT_VERSION).toMatch(CONTRACT_VERSION_PATTERN);
	});

	test("the compat floor stays at 1.6.0 and never rises above the current contract", () => {
		expect(OLDEST_SERVED_API_CONTRACT).toBe("1.6.0");
		expect(OLDEST_SERVED_API_CONTRACT).toMatch(CONTRACT_VERSION_PATTERN);
		expect(isNewerVersion(OLDEST_SERVED_API_CONTRACT, API_CONTRACT_VERSION)).toBe(false);
	});

	test("a release's contract is its major.minor.0 line", () => {
		expect(contractVersionOf("1.7.3")).toBe("1.7.0");
		expect(contractVersionOf("1.6.1")).toBe("1.6.0");
		expect(contractVersionOf("2.0.7")).toBe("2.0.0");
	});
});
