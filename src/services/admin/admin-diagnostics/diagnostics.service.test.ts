import { afterEach, expect, test } from "bun:test";

import { DomainError } from "@/utils/errors/domain.errors";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { getDiagnosticsBundle } from "./diagnostics.service";

afterEach(() => restoreModuleMocks());

test("reports a stable build error when data collection fails", async () => {
	mockModuleWithRealExports("@/services/admin/admin-diagnostics/collectors.service", {
		collectDiagnosticsData: () => Promise.reject(new Error("collector exploded")),
	});

	await expect(getDiagnosticsBundle()).rejects.toMatchObject({
		category: "internal",
		code: "admin.diagnostics.build_failed",
	});
});

test("reports a stable build error when worker compression fails", async () => {
	mockModuleWithRealExports("@/services/admin/admin-diagnostics/collectors.service", {
		collectDiagnosticsData: () =>
			Promise.resolve({
				generatedAt: "2026-01-01T12:00:00.000Z",
				system: {},
				ffmpeg: {},
				activity: {},
				logLines: [],
				errorEntries: [],
			}),
	});
	mockModuleWithRealExports("@/services/admin/admin-logs/log-bundle.runner", {
		zipLogEntries: () =>
			Promise.reject(new DomainError("internal", "Log bundle compression failed", { code: "logs.bundle_compression_failed" })),
	});

	await expect(getDiagnosticsBundle()).rejects.toMatchObject({
		category: "internal",
		code: "admin.diagnostics.build_failed",
	});
});
