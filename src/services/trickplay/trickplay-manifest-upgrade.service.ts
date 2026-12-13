import { dirname, resolve } from "node:path";
import { SERVER_VERSION } from "@/config/version.constants";
import { CORE_ARTIFACTS_OWNER } from "@/integrations/drizzle-orm/constants/media-artifacts.constants";
import { TRICKPLAY_ARTIFACT_KIND } from "@/modules/trickplay/trickplay-artifacts.utils";
import {
	computeTrickplayPathKey,
	MANIFEST_VERSION,
	resolveArtifactPath,
	resolveTrickplayDirectory,
} from "@/modules/trickplay/trickplay-storage.utils";
import { systemSettingsRepository } from "@/repositories/admin/system-settings.repository";
import { mediaArtifactsRepository } from "@/repositories/artifacts/media-artifacts.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { hasOwnTrickplayManifest, readTrickplayManifest, writeTrickplayManifest } from "@/services/trickplay/trickplay-adoption.service";
import {
	coreTrickplayRows,
	firstRow,
	groupByMediaFileId,
	modeOf,
	reconstructManifest,
} from "@/services/trickplay/trickplay-storage-migration.service";
import { errorMessage } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

const log = createLogger("TrickplayManifestUpgrade");

/**
 * Internal `system_settings` key (not a defined, admin-facing setting) holding what the last completed upgrade saw:
 * the server version, the manifest format and a fingerprint of the core trickplay catalog. The settings service
 * ignores keys it does not define, so the marker never surfaces in the UI.
 */
const TRICKPLAY_MANIFEST_UPGRADE_MARKER_KEY = "system.trickplayManifestUpgradeMarker";

/** The marker value for the catalog as it stands now: one aggregate row instead of every artifact row. */
async function currentUpgradeMarker(): Promise<string> {
	const fingerprint = await mediaArtifactsRepository.fingerprintByPluginIdAndKind(CORE_ARTIFACTS_OWNER, TRICKPLAY_ARTIFACT_KIND);

	return [
		SERVER_VERSION,
		MANIFEST_VERSION,
		fingerprint.count,
		fingerprint.mediaFiles,
		fingerprint.storageKeyBytes,
		fingerprint.latestUpdatedAt,
	].join(":");
}

export interface TrickplayManifestUpgradeResult {
	/** Generations that already had a manifest of their own. */
	readonly current: number;
	/** Generations given a manifest of their own, from the shared one or from their rows. */
	readonly written: number;
	/** Generations left alone: legacy layout, a moved video, or no readable cue track. */
	readonly skipped: number;
}

/**
 * Before manifests were per video, every video in a sidecar folder shared one `manifest.json`, so only the last writer's
 * survived. This gives each generation a manifest of its own: the shared file when it describes this video, otherwise one
 * rebuilt from the generation's rows and cue track. A boot whose marker still names this catalog skips the row
 * load entirely; stored, removed or rewritten artifact rows change the fingerprint and run the upgrade again, as
 * do a server or manifest-format change and a restored older database, which carries no matching marker.
 */
export async function upgradeTrickplayManifests(): Promise<TrickplayManifestUpgradeResult> {
	// awaits: sequential — the fingerprint read decides whether the row load below may be skipped at all
	const marker = await systemSettingsRepository.findByKey(TRICKPLAY_MANIFEST_UPGRADE_MARKER_KEY);
	const markerValue = await currentUpgradeMarker();
	if (marker?.value === markerValue) return { current: 0, written: 0, skipped: 0 };

	const groups = groupByMediaFileId(await coreTrickplayRows());
	const paths = await mediaRepository.findPathsByIds([...groups.keys()]);
	let current = 0;
	let written = 0;
	let skipped = 0;

	for (const [mediaFileId, rows] of groups) {
		const source = paths.get(mediaFileId);
		if (!source) {
			skipped++;
			continue;
		}
		const first = firstRow(rows);
		const pathKey = computeTrickplayPathKey(source.filePath);
		const mode = modeOf(first);
		try {
			const directory = dirname(resolveArtifactPath(first.storageKey));
			// Rows in the pre-path-keyed layout, or of a video that moved since, do not sit beside their own manifest.
			if (resolve(directory) !== resolve(resolveTrickplayDirectory(mode, source.filePath, pathKey))) {
				skipped++;
				continue;
			}
			if (await hasOwnTrickplayManifest(directory, pathKey)) {
				current++;
				continue;
			}
			const manifest = (await readTrickplayManifest(directory, pathKey)) ?? (await reconstructManifest(rows, source.filePath));
			if (!manifest) {
				skipped++;
				continue;
			}
			await writeTrickplayManifest({
				filePath: source.filePath,
				pathKey,
				size: manifest.size ?? source.size,
				mtimeMs: manifest.mtimeMs ?? source.sourceMtimeMs,
				frames: manifest.frames,
				sprites: manifest.sprites,
				storageMode: mode,
				artifacts: manifest.artifacts,
			});
			written++;
		} catch (error) {
			skipped++;
			log.warn("Could not give a trickplay generation its own manifest", { mediaFileId, error: errorMessage(error) });
		}
	}

	// A generation left alone may become readable later (its cue track restored), so the marker only advances on a
	// clean run; the value names the catalog as it was before this run, so rows stored during it rerun the upgrade.
	if (skipped === 0) await systemSettingsRepository.setMany([{ key: TRICKPLAY_MANIFEST_UPGRADE_MARKER_KEY, value: markerValue }]);

	return { current, written, skipped };
}
