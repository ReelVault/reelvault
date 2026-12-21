import { metadataSidecarsService } from "./metadata-sidecars.service";
import { databaseSidecarSnapshotResolver } from "./sidecar-snapshot.resolver";
import type { SidecarMetadataWriter } from "./sidecar.types";

export const sidecarMetadataWriter: SidecarMetadataWriter = metadataSidecarsService.createSidecarWriter(databaseSidecarSnapshotResolver);
