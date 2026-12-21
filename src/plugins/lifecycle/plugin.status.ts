import { type ErrorCode, isErrorCode } from "@reelvault/sdk/common";
import type { PluginLifecycleState, PluginLoadPhase, PluginRuntimeMode, PluginStatus } from "@reelvault/sdk/plugin";

import { DomainError } from "@/utils/errors/domain.errors";
import { pickDefined } from "@/utils/types/type.utils";

export interface PluginStatusInput {
	id: string;
	name: string;
	version: string;
	state: PluginLifecycleState;
	providers?: number | undefined;
	subtitleProviders?: number | undefined;
	jobs?: number | undefined;
	description?: string | undefined;
	runtimeMode?: PluginRuntimeMode | undefined;
	errorCode?: ErrorCode | undefined;
	failurePhase?: PluginLoadPhase | undefined;
}

/**
 * Stable code for a plugin load failure. A domain error keeps its own code when
 * the SDK catalogues it; anything else is classified by the phase that failed,
 * so an invalid manifest is never reported as a generic load failure. A manifest
 * failure always reports `plugin.manifest_invalid`: the card shows the code
 * without its parameters, and the specific reason belongs to the archive check
 * that reads the error itself.
 */
export function pluginErrorCode(error: unknown, failurePhase?: PluginLoadPhase): ErrorCode {
	if (failurePhase === "manifest") return "plugin.manifest_invalid";

	if (error instanceof DomainError && error.code !== error.category && isErrorCode(error.code)) return error.code;

	return "plugin.load_failed";
}

/**
 * Reloads after which the admin status recommends a restart. Bun's ESM cache never releases a
 * plugin's module graph: a measured real-plugin reload retains 0.57-1.69 MiB heap and 3.3-5.9 MiB
 * RSS, so ten reloads of one plugin already hold roughly 6-17 MiB heap / 33-59 MiB RSS and a full
 * plugin set holds hundreds of MiB. Conservative on purpose: a few config saves stay quiet, and
 * the hint arrives before the retained memory matters.
 */
export const PLUGIN_RESTART_RECOMMENDED_RELOADS = 10;

/** Server-owned policy behind the admin restart hint; a client only displays the result. */
export function isRestartRecommended(reloadCount: number): boolean {
	return reloadCount >= PLUGIN_RESTART_RECOMMENDED_RELOADS;
}

/**
 * Single construction point for the admin-facing PluginStatus shape: entity
 * counts default to zero, and absent optional fields are omitted (never
 * emitted as `undefined`) so API responses stay stable.
 */
export function createPluginStatus(input: PluginStatusInput): PluginStatus {
	return {
		id: input.id,
		name: input.name,
		version: input.version,
		state: input.state,
		providers: input.providers ?? 0,
		subtitleProviders: input.subtitleProviders ?? 0,
		jobs: input.jobs ?? 0,
		...pickDefined({
			description: input.description,
			runtimeMode: input.runtimeMode,
			errorCode: input.errorCode,
			failurePhase: input.failurePhase,
		}),
	};
}
