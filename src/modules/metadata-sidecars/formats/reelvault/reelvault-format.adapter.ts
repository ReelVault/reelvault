import { basename } from "node:path";

import type { SidecarFormatAdapter } from "@/modules/metadata-sidecars/formats/sidecar-format.adapter";
import { getSidecarMediaKind, REELVAULT_SNAPSHOT_SUFFIX } from "@/modules/metadata-sidecars/saver/sidecar-path.policy";
import { SIDECAR_SNAPSHOT_SCHEMA_VERSION } from "@/modules/metadata-sidecars/sidecar-snapshot.builder";
import type {
	CanonicalSidecarDocument,
	SidecarFormatInput,
	SidecarFormatOutput,
	SidecarSnapshotDocument,
	SidecarWriteResult,
} from "@/modules/metadata-sidecars/sidecar.types";
import { loadXmlDocumentFile } from "@/modules/metadata-sidecars/xml/xml-document.reader";
import { readXmlObject, readXmlText } from "@/modules/metadata-sidecars/xml/xml-value.reader";
import { writeXmlDocument, writeXmlIfChanged } from "@/modules/metadata-sidecars/xml/xml.writer";
import { safeParseJson } from "@/utils/text/json.utils";
import { isRecord } from "@/utils/types/type.utils";

export class ReelVaultFormatAdapter implements SidecarFormatAdapter {
	readonly id = "reelvault";
	readonly capabilities = ["read", "write"] as const;

	canRead({ documentPath }: SidecarFormatInput): Promise<boolean> {
		return Promise.resolve(basename(documentPath).toLowerCase().endsWith(REELVAULT_SNAPSHOT_SUFFIX));
	}

	async read({ documentPath }: SidecarFormatInput): Promise<CanonicalSidecarDocument | null> {
		const document = await loadXmlDocumentFile(documentPath);
		const root = document ? readXmlObject(document, "reelvault") : undefined;
		const snapshot = root ? parseSnapshot(readXmlText(root, "snapshot")) : undefined;
		if (!snapshot) return null;

		return {
			mediaKind: getSidecarMediaKind(documentPath),
			identifiers: snapshot.identifiers,
			title: snapshot.title,
			originalTitle: snapshot.originalTitle,
			year: snapshot.year,
			releaseDate: snapshot.releaseDate,
			overview: snapshot.overview,
			tagline: snapshot.tagline,
			status: snapshot.status,
			providerSnapshot: snapshot,
			artwork: {},
		};
	}

	async write({ documentPath, document, policy }: SidecarFormatOutput): Promise<SidecarWriteResult> {
		const contents = await writeXmlDocument({
			rootName: "reelvault",
			values: {
				reelvaultSchemaVersion: document.reelvaultSchemaVersion || SIDECAR_SNAPSHOT_SCHEMA_VERSION,
				snapshot: JSON.stringify(document),
			},
		});
		return await writeXmlIfChanged(documentPath, contents, policy);
	}
}

function isSidecarSnapshotDocument(value: unknown): value is SidecarSnapshotDocument {
	if (!isRecord(value)) return false;

	return typeof value.reelvaultSchemaVersion === "number" && typeof value.title === "string" && isRecord(value.identifiers);
}

function parseSnapshot(value: string | undefined): SidecarSnapshotDocument | undefined {
	if (!value) return undefined;

	const parsed = safeParseJson(value);

	return isSidecarSnapshotDocument(parsed) ? parsed : undefined;
}
