import type { Database } from "bun:sqlite";
import { titleSortKey } from "@/integrations/drizzle-orm/utils/title-sort-key.utils";
import { metadataSidecarsService } from "@/modules/metadata-sidecars/metadata-sidecars.service";
import type { CatalogImportResult, OfflineRebuildIssue } from "@/modules/metadata-sidecars/offline-rebuild.types";
import type { CanonicalSidecarDocument, SidecarDocumentReader } from "@/modules/metadata-sidecars/sidecar.types";
import { DomainError } from "@/utils/errors/domain.errors";
import type { CatalogDirectoryNode } from "./catalog-tree.walker";

export interface CatalogImporterDependencies {
	readSidecarDocument: SidecarDocumentReader;
}

export const defaultCatalogImporterDependencies: CatalogImporterDependencies = {
	readSidecarDocument: (path) => metadataSidecarsService.readDocument(path),
};

export interface CollectImportDocumentsOptions {
	readonly documents: readonly string[];
	readonly mediaKind: "movie" | "series";
	readonly skipReason: string;
	readonly skipped: OfflineRebuildIssue[];
	/** Persists one valid document; returns the number of media files it claimed. */
	readonly importDocument: (documentPath: string, document: CanonicalSidecarDocument, now: number) => number;
}

/**
 * Shared import loop: reads and validates every candidate sidecar, records
 * invalid ones as skipped, and counts entries/media files. The per-kind insert
 * work lives in the `importDocument` callback.
 */
export async function collectImportDocuments(
	dependencies: CatalogImporterDependencies,
	options: CollectImportDocumentsOptions,
): Promise<CatalogImportResult> {
	let entries = 0;
	let mediaFiles = 0;
	for (const documentPath of options.documents) {
		let document: CanonicalSidecarDocument | null;
		try {
			document = await dependencies.readSidecarDocument(documentPath);
		} catch (error) {
			// A document the reader rejects (an oversized or malformed snapshot) is
			// skipped; an unexpected read failure still aborts the rebuild.
			if (!(error instanceof DomainError) || error.category !== "validation") throw error;

			options.skipped.push({ path: documentPath, reason: options.skipReason });
			continue;
		}
		if (document?.mediaKind !== options.mediaKind || !document.title) {
			options.skipped.push({ path: documentPath, reason: options.skipReason });
			continue;
		}

		mediaFiles += options.importDocument(documentPath, document, Date.now());
		entries++;
	}

	return { entries, mediaFiles };
}

/**
 * Import skeleton shared by the movie and series catalog importers: owns the
 * dependencies and runs the collect loop; subclasses only describe the
 * documents they claim and how one valid document is persisted.
 */
export abstract class CatalogImporter {
	private readonly dependencies: CatalogImporterDependencies;

	constructor(dependencies: CatalogImporterDependencies = defaultCatalogImporterDependencies) {
		this.dependencies = dependencies;
	}

	async import(
		database: Database,
		libraryId: string,
		root: string,
		tree: ReadonlyMap<string, CatalogDirectoryNode>,
		skipped: OfflineRebuildIssue[],
	): Promise<CatalogImportResult> {
		return await collectImportDocuments(this.dependencies, this.buildImportOptions(database, libraryId, root, tree, skipped));
	}

	protected abstract buildImportOptions(
		database: Database,
		libraryId: string,
		root: string,
		tree: ReadonlyMap<string, CatalogDirectoryNode>,
		skipped: OfflineRebuildIssue[],
	): CollectImportDocumentsOptions;
}

/** Metadata row shared by the movie and series offline catalog importers. */
export function insertMetadataRow(
	database: Database,
	{ id, type, document, now }: { id: string; type: "movie" | "tv_show"; document: CanonicalSidecarDocument; now: number },
): void {
	const titleKey = titleSortKey(document.title ?? "");
	database.run(
		"INSERT INTO metadata (id, stable_key, title, sort_title_key, title_key, original_title, overview, tagline, type, status, release_date, popularity, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
		[
			id,
			id,
			document.title ?? null,
			// Sidecar documents carry no sort-title override, so both stored keys fold the title.
			titleKey,
			titleKey,
			document.originalTitle ?? null,
			document.overview ?? null,
			document.tagline ?? null,
			type,
			document.status ?? null,
			document.releaseDate ?? (document.year ? `${document.year}-01-01` : ""),
			now,
			now,
		],
	);
}
