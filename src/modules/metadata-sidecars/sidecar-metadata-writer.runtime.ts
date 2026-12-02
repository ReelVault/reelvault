import { metadataSidecarsService } from "./metadata-sidecars.service";
import type { SidecarMetadataWriter } from "./sidecar.types";
import { databaseSidecarSnapshotResolver } from "./sidecar-snapshot.resolver";

export const sidecarMetadataWriter: SidecarMetadataWriter = metadataSidecarsService.createSidecarWriter(databaseSidecarSnapshotResolver);
