import type { PlaybackArtifact } from "@reelvault/sdk/common";

import { CORE_ARTIFACTS_OWNER } from "@/integrations/drizzle-orm/constants/media-artifacts.constants";
import { mediaArtifactsService } from "@/services/artifacts/media-artifacts.service";

/** The artifact kind written by the built-in generator; plugins may write previews under their own owner. */
export const TRICKPLAY_ARTIFACT_KIND = "trickplay" as const;

/** The core trickplay artifacts a media file currently has, whichever generation wrote them. */
export async function listCoreTrickplayArtifacts(mediaFileId: string): Promise<PlaybackArtifact[]> {
	const artifacts = await mediaArtifactsService.list(mediaFileId);

	return artifacts.filter((artifact) => isCoreTrickplayArtifact(artifact));
}

/** Whether an artifact belongs to the core trickplay generation rather than a plugin preview. */
export function isCoreTrickplayArtifact(artifact: { pluginId: string; kind: string }): boolean {
	return artifact.pluginId === CORE_ARTIFACTS_OWNER && artifact.kind === TRICKPLAY_ARTIFACT_KIND;
}
