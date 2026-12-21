import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { file as bunFile } from "bun";

import { isSafeDataDirectoryPath } from "@/config/definitions/paths.definitions";
import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createDirectory, directoryExists, removeTree } from "@/utils/filesystem/directory.utils";
import { fileExists, restrictToOwnerSync } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";

const logger = createLogger("ServerDataUtils");

/**
 * Creates only the directory that holds the SQLite file. Every other data
 * directory follows the configurable `paths.*` settings, whose stored values
 * are readable only after the database is open, migrated and the runtime
 * settings have loaded.
 */
export async function ensureDatabaseDirectory(): Promise<void> {
	const sqlitePath = serverConfig.paths.sqlite;
	await createDirectory(dirname(sqlitePath));

	if (!(await fileExists(sqlitePath))) throw new DomainError("internal", "No database file", { code: "database.file_missing" });
}

/**
 * Creates and wipes the data directories from the effective (post-init)
 * settings. Call only after `systemSettingsService.init()`: before that,
 * `serverConfig.paths.*` returns the definition defaults instead of the
 * stored overrides.
 */
export async function prepareRuntimeDirectories(): Promise<void> {
	// awaits: sequential — the data directories exist before startup cleanup runs
	await ensureDataDirectories();
	await cleanupStartupDirectories({ includeTempDirectories: true });
}

export async function ensureDataDirectories(): Promise<void> {
	if (!(await fileExists(serverConfig.paths.sqlite)))
		throw new DomainError("internal", "No database file", { code: "database.file_missing" });

	const directories = [
		serverConfig.paths.cache,
		serverConfig.paths.images,
		join(serverConfig.paths.images, "posters"),
		join(serverConfig.paths.images, "backdrops"),
		join(serverConfig.paths.images, "people"),
		join(serverConfig.paths.images, "profiles"),
		join(serverConfig.paths.images, "others"),
		join(serverConfig.paths.images, ".cache"),
		serverConfig.paths.imageTmp,
		serverConfig.paths.libraryIcons,
		serverConfig.paths.plugins,
		serverConfig.paths.downloads,
		serverConfig.paths.transcodes,
		serverConfig.paths.logs,
		serverConfig.paths.backups,
	];

	const safeDirectories: string[] = [];
	for (const dir of directories) {
		// A stored legacy value such as `/` must never become a write or cleanup target.
		if (!isSafeDataDirectoryPath(dir)) {
			logger.error("Refusing an unsafe configured data directory", { dir });
			continue;
		}
		safeDirectories.push(dir);
	}

	const creationResults = await mapConcurrent(safeDirectories, systemResourcesService.getIoConcurrency(), async (dir) => {
		const created = await createDirectory(dir);
		// The backups folder holds full database copies: owner-only from the first
		// boot, not only after the first backup through the admin API.
		if (created && dir === serverConfig.paths.backups) restrictToOwnerSync(dir, "directory");

		return { dir, created };
	});
	// Boot continues (existing installs on odd mounts must not be locked out),
	// but the failure is reported once here instead of as scattered write errors.
	const failedDirs = creationResults.filter((entry) => !entry.created).map((entry) => entry.dir);
	if (failedDirs.length > 0) {
		logger.error("Failed to create data directories — writes into them will fail", { failedDirs });
	}
}

export async function cleanupStartupDirectories({
	targets,
	excludeEntryNames,
	signal,
	includeTempDirectories = false,
}: {
	targets?: string[];
	excludeEntryNames?: ReadonlySet<string>;
	signal?: AbortSignal;
	/** Only the boot call may wipe `.tmp`: background jobs keep scratch files
	 * there, and a periodic sweep would delete them while ffmpeg still writes. */
	includeTempDirectories?: boolean;
} = {}): Promise<void> {
	// images/.cache is deliberately NOT wiped: it holds resized poster/backdrop
	// variants keyed by source mtime/size with its own eviction. Deleting it on
	// every boot would force a full artwork re-encode on first view after each
	// restart — a sustained CPU storm on weak hosts.
	const cleanupTargets = targets ?? [serverConfig.paths.transcodes, serverConfig.paths.imageTmp];
	const tempDirectoryNames = new Set([basename(serverConfig.paths.transcodeTmp), basename(serverConfig.paths.imageTmp)]);

	for (const targetDir of cleanupTargets) {
		signal?.throwIfAborted();
		if (!isSafeDataDirectoryPath(targetDir)) {
			logger.error("Refusing to clean an unsafe startup directory", { targetDir });
			continue;
		}
		try {
			if (await directoryExists(targetDir)) {
				const entries = await readdir(targetDir);
				// Bounded concurrency — an unbounded Promise.all over hundreds of
				// HLS sessions would flood the I/O thread pool right before listen().
				// Bounded by measured capacity — a slow disk/SD card must not queue
				// deep parallel unlink waves right at boot.
				await mapConcurrent(
					entries,
					systemResourcesService.getIoConcurrency(),
					(entry) => {
						if (excludeEntryNames?.has(entry)) return Promise.resolve();
						if (!includeTempDirectories && tempDirectoryNames.has(entry)) return Promise.resolve();

						return removeTree(join(targetDir, entry));
					},
					signal,
				);
			}

			await createDirectory(targetDir);
		} catch (error) {
			logger.warn("Failed to clean up startup directory", { targetDir, err: error });
		}
	}

	logger.info("Temporary directories cleaned up successfully", { tempDirectoriesPreserved: !includeTempDirectories });
}

/** Paths buffered between stat batches; bounds the walk's transient memory. */
const MEASURE_DIRECTORY_BATCH_SIZE = 1024;

/**
 * Total size and file count of a directory tree (symlinks excluded).
 *
 * Files are statted in batches as the walk reaches them, so a tree with
 * hundreds of thousands of files never materializes every path (and then
 * every size) at once. Callers cache the result (60s TTL) so this never
 * sits on a request hot path.
 */
export async function measureDirectory(dir: string): Promise<{ bytes: number; files: number }> {
	const stack = [dir];
	let batch: string[] = [];
	let bytes = 0;
	let files = 0;

	const flushBatch = async (): Promise<void> => {
		if (batch.length === 0) return;

		const sizes = await mapConcurrent(batch, systemResourcesService.getIoConcurrency(), async (filePath) => {
			try {
				return (await bunFile(filePath).stat()).size;
			} catch {
				// file vanished mid-measure — count it with zero bytes
				return 0;
			}
		});
		for (const size of sizes) {
			bytes += size;
			files += 1;
		}
		batch = [];
	};

	while (stack.length > 0) {
		const current = stack.pop() ?? "";
		let entries: Dirent[];
		try {
			entries = await readdir(current, { withFileTypes: true });
		} catch {
			continue; // directory vanished mid-walk or is unreadable — treat as empty
		}

		for (const entry of entries) {
			const entryPath = join(current, entry.name);
			if (entry.isDirectory()) {
				stack.push(entryPath);
			} else if (entry.isFile()) {
				batch.push(entryPath);
				if (batch.length >= MEASURE_DIRECTORY_BATCH_SIZE) await flushBatch();
			}
		}
	}

	await flushBatch();

	return { bytes, files };
}
