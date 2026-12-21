import type { SeekCandidate } from "@reelvault/sdk/plugin";

import { assertHookChangesAllowed, hookCandidateInvalid, PLUGIN_HOOK_NAMES, pluginHookBus } from "@/system/extensions/plugin.hooks";
import { isFiniteNumber } from "@/utils/types/type.utils";

/**
 * Runs `beforeSeek` and returns the position to seek to. A plugin may change the position, but a changed position must
 * stay within 0 and the file's duration; the session itself is never changed by the hook.
 */
export async function runBeforeSeek(sessionId: string, position: number, duration: number | null): Promise<number> {
	const hook = PLUGIN_HOOK_NAMES.seek;
	// NaN falls through: it never equals itself, so the unchanged-request return below never applied to it.
	if (!(pluginHookBus.hasHandlers(hook) || Number.isNaN(position))) return position;
	const original: SeekCandidate = { sessionId, position };
	const candidate = await pluginHookBus.run(hook, original);
	assertHookChangesAllowed(hook, original, candidate, ["position"]);
	// An unchanged request is left to the core clamp, which also handles positions outside the file.
	if (candidate.position === position) return position;

	const within = isFiniteNumber(candidate.position) && candidate.position >= 0 && (duration === null || candidate.position <= duration);
	if (!within) throw hookCandidateInvalid(hook, "position");

	return candidate.position;
}
