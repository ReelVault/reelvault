import { describe, expect, test } from "bun:test";

import { collectEnvironment, describeEnvironment, type EnvironmentFingerprint, environmentMismatches } from "./environment.utils";

function fingerprint(overrides: Partial<EnvironmentFingerprint> = {}): EnvironmentFingerprint {
	return {
		platform: "linux",
		arch: "x64",
		kernelRelease: "6.10.0",
		cpuModel: "AMD Ryzen 7 7800X3D 8-Core Processor",
		cpuCount: 16,
		totalMemoryBytes: 32 * 1024 ** 3,
		bunVersion: "1.5.0",
		loadAverage: [0.5, 0.4, 0.3],
		cpuGovernor: "powersave",
		...overrides,
	};
}

describe("environmentMismatches", () => {
	test("identical hosts report nothing", () => {
		expect(environmentMismatches(fingerprint(), fingerprint())).toEqual([]);
	});

	test("a different CPU or Bun version is refused with both values named", () => {
		const mismatches = environmentMismatches(fingerprint({ bunVersion: "1.6.0" }), fingerprint());
		expect(mismatches).toEqual(["bunVersion: saved 1.5.0, current 1.6.0"]);
	});

	test("kernel, governor and load do not refuse a comparison", () => {
		const current = fingerprint({ kernelRelease: "6.11.2", cpuGovernor: "performance", loadAverage: [3, 2, 1] });
		expect(environmentMismatches(current, fingerprint())).toEqual([]);
	});

	test("memory and core count are part of the identity", () => {
		const mismatches = environmentMismatches(fingerprint({ cpuCount: 8, totalMemoryBytes: 16 * 1024 ** 3 }), fingerprint());
		expect(mismatches).toHaveLength(2);
	});
});

describe("collectEnvironment", () => {
	test("reports the running host", () => {
		const environment = collectEnvironment();
		expect(environment.cpuCount).toBeGreaterThan(0);
		expect(environment.totalMemoryBytes).toBeGreaterThan(0);
		expect(environment.bunVersion).not.toBe("unknown");
		expect(environment.loadAverage).toHaveLength(3);
	});

	test("describes itself in one line with the memory in GiB", () => {
		expect(describeEnvironment(fingerprint({ totalMemoryBytes: 30 * 1024 ** 3 }))).toContain("30.0 GiB");
	});
});
