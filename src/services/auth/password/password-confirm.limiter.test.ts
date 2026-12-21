import { afterEach, describe, expect, test } from "bun:test";

import { clearPasswordConfirmations, consumePasswordConfirmation } from "./password-confirm.limiter";

afterEach(() => {
	clearPasswordConfirmations();
});

/** The error code one confirmation is refused with, or undefined when it is allowed. */
function refusalOf(userId: string): string | undefined {
	try {
		consumePasswordConfirmation(userId);
	} catch (error) {
		return (error as { code?: string }).code;
	}

	return undefined;
}

function consumeTen(userId: string): void {
	for (let attempt = 0; attempt < 10; attempt += 1) consumePasswordConfirmation(userId);
}

describe("consumePasswordConfirmation", () => {
	test("refuses the eleventh confirmation for one account in the window", () => {
		consumeTen("account-1");

		expect(refusalOf("account-1")).toBe("rate_limit.exceeded");
	});

	test("keeps another account's budget independent", () => {
		consumeTen("account-1");

		expect(refusalOf("account-2")).toBeUndefined();
	});
});
