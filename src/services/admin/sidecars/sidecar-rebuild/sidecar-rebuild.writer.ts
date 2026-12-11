import { getSidecarPathPolicy } from "@/modules/metadata-sidecars/saver/sidecar-path.policy";
import type {
	SidecarFlavor,
	SidecarMetadataWriter,
	SidecarSnapshotDocument,
	SidecarWritePolicy,
	SidecarWriteResult,
} from "@/modules/metadata-sidecars/sidecar.types";

/**
 * Plans the exact document paths the real writer would use, without resolving
 * snapshots or touching disk. A dry run drives the same storage service with
 * this writer, so series/season dedupe is identical to a real rebuild.
 */
export class PlanningSidecarWriter implements SidecarMetadataWriter {
	readonly paths = new Set<string>();

	saveMovie({
		movieDirectory,
		flavor = "reelvault",
	}: {
		metadataId: string;
		movieDirectory: string;
		flavor?: SidecarFlavor | undefined;
		policy?: SidecarWritePolicy | undefined;
	}): Promise<SidecarWriteResult> {
		return Promise.resolve(this.plan(getSidecarPathPolicy(flavor).movie(movieDirectory)));
	}

	saveSeries({
		seriesDirectory,
		flavor = "reelvault",
	}: {
		metadataId: string;
		seriesDirectory: string;
		flavor?: SidecarFlavor | undefined;
		policy?: SidecarWritePolicy | undefined;
	}): Promise<SidecarWriteResult> {
		return Promise.resolve(this.plan(getSidecarPathPolicy(flavor).series(seriesDirectory)));
	}

	saveSeason({
		seasonDirectory,
		seasonNumber,
		flavor = "reelvault",
	}: {
		seasonId: string;
		seasonDirectory: string;
		seasonNumber: number;
		flavor?: SidecarFlavor | undefined;
		snapshot?: SidecarSnapshotDocument | undefined;
		policy?: SidecarWritePolicy | undefined;
	}): Promise<SidecarWriteResult> {
		return Promise.resolve(this.plan(getSidecarPathPolicy(flavor).season(seasonDirectory, seasonNumber)));
	}

	saveEpisode({
		episodeDirectory,
		videoBaseName,
		flavor = "reelvault",
	}: {
		episodeId: string;
		episodeDirectory: string;
		videoBaseName: string;
		flavor?: SidecarFlavor | undefined;
		snapshot?: SidecarSnapshotDocument | undefined;
		policy?: SidecarWritePolicy | undefined;
	}): Promise<SidecarWriteResult> {
		return Promise.resolve(this.plan(getSidecarPathPolicy(flavor).episode(episodeDirectory, videoBaseName)));
	}

	private plan(documentPath: string): SidecarWriteResult {
		this.paths.add(documentPath);

		return { documentPath, writtenFiles: [] };
	}
}
