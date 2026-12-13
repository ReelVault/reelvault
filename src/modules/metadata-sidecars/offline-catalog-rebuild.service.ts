import { Database } from "bun:sqlite";
import { rename } from "node:fs/promises";
import { resolve } from "node:path";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import { RECOMPUTE_PRESENCE_STAMP_SQL } from "@/repositories/catalog/metadata/media-presence.writer";
import { RECOMPUTE_RUNTIME_SECONDS_SQL } from "@/repositories/catalog/metadata/runtime-seconds.writer";
import { RECOMPUTE_DEFAULT_VIDEO_HEIGHT_SQL } from "@/repositories/media/media-files/default-video-height.writer";
import { DomainError } from "@/utils/errors/domain.errors";
import { withTempPath } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { metadataSidecarsService } from "./metadata-sidecars.service";
import { CatalogMoviesImporter } from "./offline/catalog-movies.importer";
import { CatalogSchemaBuilder } from "./offline/catalog-schema.builder";
import { CatalogSeriesImporter } from "./offline/catalog-series.importer";
import { CatalogTreeWalker } from "./offline/catalog-tree.walker";
import type { OfflineRebuildIssue, OfflineRebuildReport } from "./offline-rebuild.types";
import type { SidecarDocumentReader } from "./sidecar.types";

interface OfflineCatalogRebuildService {
	rebuild(input: {
		libraries: Array<{ id: string; type: "movies" | "tv_shows"; paths: string[] }>;
		outputDatabasePath: string;
	}): Promise<OfflineRebuildReport>;
}

export class SqliteOfflineCatalogRebuildService implements OfflineCatalogRebuildService {
	readonly serviceName = "SqliteOfflineCatalogRebuildService";
	readonly logger = createLogger("SqliteOfflineCatalogRebuildService");

	private readonly readSidecarDocument: SidecarDocumentReader;
	private readonly treeWalker: CatalogTreeWalker;
	private readonly schemaBuilder: CatalogSchemaBuilder;
	private readonly moviesImporter: CatalogMoviesImporter;
	private readonly seriesImporter: CatalogSeriesImporter;

	constructor(readSidecarDocument?: SidecarDocumentReader) {
		this.readSidecarDocument = readSidecarDocument ?? ((path) => metadataSidecarsService.readDocument(path));
		this.treeWalker = new CatalogTreeWalker();
		this.schemaBuilder = new CatalogSchemaBuilder();
		this.moviesImporter = new CatalogMoviesImporter({ readSidecarDocument: (path) => this.readSidecarDocument(path) });
		this.seriesImporter = new CatalogSeriesImporter({ readSidecarDocument: (path) => this.readSidecarDocument(path) });
	}

	async rebuild({
		libraries,
		outputDatabasePath,
	}: {
		libraries: Array<{ id: string; type: "movies" | "tv_shows"; paths: string[] }>;
		outputDatabasePath: string;
	}): Promise<OfflineRebuildReport> {
		const skipped: OfflineRebuildIssue[] = [];
		let importedMovies = 0;
		let importedMediaFiles = 0;

		return await withTempPath(
			outputDatabasePath,
			".tmp",
			async (temporaryPath) => {
				const database = new Database(temporaryPath);
				try {
					await this.schemaBuilder.createSchema(database);
					// SQLite ignores foreign_keys changes inside a transaction.
					database.run("PRAGMA foreign_keys = ON");
					database.run("BEGIN");
					for (const library of libraries) {
						const now = Date.now();
						database.run(
							"INSERT INTO libraries (id, name, type, metadata_storage_mode, created_at, updated_at) VALUES (?, ?, ?, 'database', ?, ?)",
							[library.id, library.id, library.type, now, now],
						);
						for (const path of library.paths) {
							const libraryPathId = crypto.randomUUID();
							const pathNow = Date.now();
							database.run(
								"INSERT INTO library_paths (id, library_id, stable_key, path, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)",
								[libraryPathId, library.id, libraryPathId, resolve(path), pathNow, pathNow],
							);
							const tree = await this.treeWalker.collect(path);
							let result: Awaited<ReturnType<typeof this.moviesImporter.import>>;
							if (library.type === "movies") {
								result = await this.moviesImporter.import(database, library.id, path, tree, skipped);
							} else {
								result = await this.seriesImporter.import(database, library.id, path, tree, skipped);
							}
							importedMovies += result.entries;
							importedMediaFiles += result.mediaFiles;
						}
					}

					// The importers write media rows directly, so seed the maintained
					// summaries before the rebuilt catalog can be served.
					database.run(RECOMPUTE_PRESENCE_STAMP_SQL);
					database.run(RECOMPUTE_RUNTIME_SECONDS_SQL);
					database.run(RECOMPUTE_DEFAULT_VIDEO_HEIGHT_SQL);
					database.run("COMMIT");

					const foreignKeyErrors = database.query("PRAGMA foreign_key_check").all();
					if (foreignKeyErrors.length > 0)
						throw new DomainError("internal", `Offline rebuild foreign key validation failed: ${JSON.stringify(foreignKeyErrors)}`, {
							code: "database.foreign_key_violation",
						});
				} catch (error) {
					if (database.inTransaction) database.run("ROLLBACK");
					throw error;
				} finally {
					database.close();
				}

				databaseMaintenanceRepository.shutdownIfConfiguredDatabasePath(outputDatabasePath);
				await rename(temporaryPath, outputDatabasePath);

				return { importedMovies, importedMediaFiles, skipped };
			},
			{ cleanupOnFailureOnly: true },
		);
	}
}
