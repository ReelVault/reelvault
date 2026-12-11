import { dirname, resolve } from "node:path";
import { computeTrickplayPathKey, resolveArtifactPath, resolveTrickplayDirectory } from "@/modules/trickplay/trickplay-storage.utils";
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
 * rebuilt from the generation's rows and cue track. It is safe to run on every boot — a generation that is already
 * covered costs one file check.
 */
export async function upgradeTrickplayManifests(): Promise<TrickplayManifestUpgradeResult> {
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

	return { current, written, skipped };
}
