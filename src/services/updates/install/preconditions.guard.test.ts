import { describe, expect, test } from "bun:test";
import { assertSameApiContract } from "@/services/updates/install/preconditions.guard";
import { DomainError } from "@/utils/errors/domain.errors";

/** The refusal code of a combined install's contract check, or null when the two releases pass it. */
function refusalCodeOf(serverRelease: string, webRelease: string): string | null {
	try {
		assertSameApiContract(serverRelease, webRelease);

		return null;
	} catch (error) {
		if (error instanceof DomainError) return error.code;

		throw error;
	}
}

describe("assertSameApiContract", () => {
	test("lets a server 1.5.2 release install alongside a web 1.5.0 release, since both speak the 1.5 contract", () => {
		expect(refusalCodeOf("1.5.2", "1.5.0")).toBeNull();
	});

	test("refuses a server 1.6.0 release with a web 1.5.0 release as a contract mismatch", () => {
		expect(() => assertSameApiContract("1.6.0", "1.5.0")).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "update.contract_mismatch",
				params: { serverContract: "1.6.0", webContract: "1.5.0" },
			}),
		);
	});

	test("refuses a server 1.5.2 release with a web 1.4.9 release, since the 1.4 web UI speaks another contract", () => {
		expect(refusalCodeOf("1.5.2", "1.4.9")).toBe("update.contract_mismatch");
	});
});
