import type { ErrorCode } from "@reelvault/sdk/common";

import { DomainError } from "@/utils/errors/domain.errors";

import { buildDiagnosticsBundle } from "./builder.service";
import { collectDiagnosticsData } from "./collectors.service";
import type { DiagnosticsBundle } from "./diagnostics.types";

export const DIAGNOSTICS_BUILD_FAILED_CODE = "admin.diagnostics.build_failed" satisfies ErrorCode;

/** Collects and packages a redacted support bundle, reporting one stable code when any step fails. */
export async function getDiagnosticsBundle(signal?: AbortSignal): Promise<DiagnosticsBundle> {
	try {
		const input = await collectDiagnosticsData(signal);

		return await buildDiagnosticsBundle(input, signal);
	} catch (error) {
		if (error instanceof DomainError && error.code === DIAGNOSTICS_BUILD_FAILED_CODE) throw error;

		throw new DomainError("internal", "Diagnostic bundle could not be built", {
			cause: error,
			code: DIAGNOSTICS_BUILD_FAILED_CODE,
		});
	}
}
