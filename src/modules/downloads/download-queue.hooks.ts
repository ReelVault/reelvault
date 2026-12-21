import type { DownloadQueueCandidate } from "@reelvault/sdk/plugin";

import type { DownloadQuality } from "@/integrations/drizzle-orm/constants/downloads.constants";
import { assertHookChangesAllowed, hookCandidateInvalid, PLUGIN_HOOK_NAMES, pluginHookBus } from "@/system/extensions/plugin.hooks";

import { DEFAULT_DOWNLOAD_QUALITY, isDownloadQuality } from "./download-quality.utils";

/**
 * Runs `beforeDownloadQueue` and returns the quality to queue. A plugin may change the quality only to one of the
 * qualities a client may request; the profile and the media file never change. An unknown quality falls back to the default.
 */
export async function runBeforeDownloadQueue(original: DownloadQueueCandidate): Promise<DownloadQuality> {
	const hook = PLUGIN_HOOK_NAMES.downloadQueue;
	if (!pluginHookBus.hasHandlers(hook)) {
		return isDownloadQuality(original.quality) ? original.quality : DEFAULT_DOWNLOAD_QUALITY;
	}
	const candidate = await pluginHookBus.run(hook, original);
	assertHookChangesAllowed(hook, original, candidate, ["quality"]);
	if (candidate.quality !== original.quality && !isDownloadQuality(candidate.quality)) throw hookCandidateInvalid(hook, "quality");

	return isDownloadQuality(candidate.quality) ? candidate.quality : DEFAULT_DOWNLOAD_QUALITY;
}
