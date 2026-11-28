import { afterEach, expect, test } from "bun:test";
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
