import { describe, expect, it } from "bun:test";

import { compareContracts, contractCompatibilityOf, contractMismatchWarning } from "./update-contract.utils";

describe("compareContracts", () => {
	it("orders contracts as semantic versions, so 1.10.0 is newer than 1.9.0", () => {
		expect(compareContracts("1.10.0", "1.9.0")).toBe("server_newer");
		expect(compareContracts("1.9.0", "1.10.0")).toBe("web_newer");
	});

	it("reports matching contracts as matching", () => {
		expect(compareContracts("1.5.0", "1.5.0")).toBe("matching");
	});

	it("ranks a release above its prerelease", () => {
		expect(compareContracts("2.0.0", "2.0.0-rc.1")).toBe("server_newer");
	});

	it("returns null when a contract is not a plain semantic version, so it proves neither a match nor a mismatch", () => {
		expect(compareContracts("v1.5.0", "1.5.0")).toBeNull();
		expect(compareContracts("1.5", "1.5.0")).toBeNull();
		expect(compareContracts("1.5.0", "")).toBeNull();
	});
});

describe("contractCompatibilityOf", () => {
	it("reports updating while a combined install replaces both components", () => {
		expect(contractCompatibilityOf({ serverContract: "1.5.0", webContract: "1.4.0", combinedInstallRunning: true })).toBe("updating");
	});

	it("compares the server's contract with the installed web UI's contract", () => {
		expect(contractCompatibilityOf({ serverContract: "1.5.0", webContract: "1.4.0", combinedInstallRunning: false })).toBe("server_newer");
	});

	it("leaves the field out when the installed web UI's contract is unknown", () => {
		expect(contractCompatibilityOf({ serverContract: "1.5.0", webContract: null, combinedInstallRunning: false })).toBeUndefined();
	});
});

describe("contractMismatchWarning", () => {
	it("tells the operator to update the web UI when the server speaks a newer contract", () => {
		expect(contractMismatchWarning("1.5.0", "1.4.0")).toEqual({
			message: "The installed web UI speaks an older API contract than this server; update the web UI",
			params: { serverContract: "1.5.0", webContract: "1.4.0", compatibility: "server_newer" },
		});
	});

	it("tells the operator to update the server when the web UI speaks a newer contract", () => {
		expect(contractMismatchWarning("1.4.0", "1.5.0")).toEqual({
			message: "The installed web UI speaks a newer API contract than this server; update the server",
			params: { serverContract: "1.4.0", webContract: "1.5.0", compatibility: "web_newer" },
		});
	});

	it("stays silent when the contracts match", () => {
		expect(contractMismatchWarning("1.5.0", "1.5.0")).toBeNull();
	});

	it("stays silent when the web UI's contract is unknown", () => {
		expect(contractMismatchWarning("1.5.0", null)).toBeNull();
	});

	it("stays silent when the web UI's contract is not a plain semantic version", () => {
		expect(contractMismatchWarning("1.5.0", "dev")).toBeNull();
	});
});
