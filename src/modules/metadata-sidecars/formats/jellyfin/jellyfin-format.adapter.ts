import { basename } from "node:path";
import type { SidecarFormatAdapter } from "@/modules/metadata-sidecars/formats/sidecar-format.adapter";
import { REELVAULT_SNAPSHOT_SUFFIX } from "@/modules/metadata-sidecars/saver/sidecar-path.policy";
import type { SidecarFormatInput } from "@/modules/metadata-sidecars/sidecar.types";
import { loadXmlDocumentFile, MAX_XML_DOCUMENT_BYTES } from "@/modules/metadata-sidecars/xml/xml-document.reader";
import { getFileStats, readFile } from "@/utils/file.utils";
import { readTitleDocument } from "./jellyfin-common.utils";

export class JellyfinFormatAdapter implements SidecarFormatAdapter {
	readonly id = "jellyfin";
	readonly capabilities = ["read"] as const;

	canRead({ documentPath }: SidecarFormatInput): Promise<boolean> {
		const fileName = basename(documentPath).toLowerCase();

		// The app's own snapshots also end in `.nfo` — they must never be claimed
		// by the Jellyfin reader, or a registry-order change would break them.
		return Promise.resolve(fileName.endsWith(".nfo") && !fileName.endsWith(REELVAULT_SNAPSHOT_SUFFIX));
	}

	async read(input: SidecarFormatInput) {
		const content = input.content ?? (await readBoundedSidecarDocument(input.documentPath));
		if (content === null) return null;

		// Validate and parse once, then pick the root. Each candidate reader used
		// to re-validate and re-parse the same document — 4x for an episode NFO.
		const document = await loadXmlDocumentFile(input.documentPath, content);
		if (!document) return null;

		return (
			(await readTitleDocument(
				{ ...input, content },
				{ root: "movie", mediaKind: "movie", releaseDateElement: "premiered", withTagline: true },
				document,
			)) ??
			(await readTitleDocument(
				{ ...input, content },
				{ root: "tvshow", mediaKind: "series", releaseDateElement: "premiered" },
				document,
			)) ??
			(await readTitleDocument(
				{ ...input, content },
				{ root: "season", mediaKind: "season", releaseDateElement: ["premiered", "aired"] },
				document,
			)) ??
			(await readTitleDocument(
				{ ...input, content },
				{ root: "episodedetails", mediaKind: "episode", releaseDateElement: "aired" },
				document,
			))
		);
	}
}

/** Stat before reading: the 2 MB cap must be enforced before a huge `.nfo` enters JS memory. */
async function readBoundedSidecarDocument(documentPath: string): Promise<string | null> {
	const stats = await getFileStats(documentPath);
	if (!stats || stats.size > MAX_XML_DOCUMENT_BYTES) return null;

	return await readFile(documentPath, "utf8").catch(() => null);
}
