import { dirname } from "node:path";

import { invalidateLocalNfoDirectoryCache } from "@/modules/metadata-sidecars/files/local-nfo.locator";
import { invalidateSidecarDocumentCache } from "@/modules/metadata-sidecars/files/local-sidecar-document.cache";
import type { SidecarFormatRegistry } from "@/modules/metadata-sidecars/formats/sidecar-format.registry";
import type {
	SidecarFlavor,
	SidecarMetadataWriter,
	SidecarSnapshotDocument,
	SidecarSnapshotResolver,
	SidecarWritePolicy,
	SidecarWriteResult,
} from "@/modules/metadata-sidecars/sidecar.types";
import { DomainError } from "@/utils/errors/domain.errors";

import { getSidecarPathPolicy } from "./sidecar-path.policy";

export class RegistrySidecarMetadataWriter implements SidecarMetadataWriter {
	private readonly registry: SidecarFormatRegistry;
	private readonly snapshots: SidecarSnapshotResolver;

	constructor(registry: SidecarFormatRegistry, snapshots: SidecarSnapshotResolver) {
		this.registry = registry;
		this.snapshots = snapshots;
	}

	async saveMovie({
		metadataId,
		movieDirectory,
		flavor = "reelvault",
		policy,
	}: {
		metadataId: string;
		movieDirectory: string;
		flavor?: SidecarFlavor | undefined;
		policy?: SidecarWritePolicy | undefined;
	}): Promise<SidecarWriteResult> {
		return await this.write(flavor, getSidecarPathPolicy(flavor).movie(movieDirectory), await this.snapshots.metadata(metadataId), policy);
	}

	async saveSeries({
		metadataId,
		seriesDirectory,
		flavor = "reelvault",
		policy,
	}: {
		metadataId: string;
		seriesDirectory: string;
		flavor?: SidecarFlavor | undefined;
		policy?: SidecarWritePolicy | undefined;
	}): Promise<SidecarWriteResult> {
		return await this.write(
			flavor,
			getSidecarPathPolicy(flavor).series(seriesDirectory),
			await this.snapshots.metadata(metadataId),
			policy,
		);
	}

	async saveSeason({
		seasonId,
		seasonDirectory,
		seasonNumber,
		flavor = "reelvault",
		snapshot,
		policy,
	}: {
		seasonId: string;
		seasonDirectory: string;
		seasonNumber: number;
		flavor?: SidecarFlavor | undefined;
		snapshot?: SidecarSnapshotDocument | undefined;
		policy?: SidecarWritePolicy | undefined;
	}): Promise<SidecarWriteResult> {
		return await this.write(
			flavor,
			getSidecarPathPolicy(flavor).season(seasonDirectory, seasonNumber),
			snapshot ?? (await this.snapshots.season(seasonId)),
			policy,
		);
	}

	async saveEpisode({
		episodeId,
		episodeDirectory,
		videoBaseName,
		flavor = "reelvault",
		snapshot,
		policy,
	}: {
		episodeId: string;
		episodeDirectory: string;
		videoBaseName: string;
		flavor?: SidecarFlavor | undefined;
		snapshot?: SidecarSnapshotDocument | undefined;
		policy?: SidecarWritePolicy | undefined;
	}): Promise<SidecarWriteResult> {
		return await this.write(
			flavor,
			getSidecarPathPolicy(flavor).episode(episodeDirectory, videoBaseName),
			snapshot ?? (await this.snapshots.episode(episodeId)),
			policy,
		);
	}

	private async write(
		flavor: SidecarFlavor,
		documentPath: string,
		document: SidecarSnapshotDocument,
		policy: SidecarWritePolicy | undefined,
	): Promise<SidecarWriteResult> {
		const adapter = this.registry.find(flavor);
		if (!adapter?.write)
			throw new DomainError("internal", `Sidecar format adapter is not registered for writing: ${flavor}`, {
				code: "sidecar.adapter_not_registered",
			});

		const result = await adapter.write({ documentPath, document, policy });
		// The locator's per-directory listing is only refreshed after a successful
		// write, so a rejected write cannot make a phantom sidecar visible.
		invalidateLocalNfoDirectoryCache(dirname(documentPath));
		invalidateSidecarDocumentCache(documentPath);

		return result;
	}
}
