import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { sleep } from "bun";

import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { extractArchiveInWorker } from "./plugin-package-extract.runner";
import { pluginPackageTempDirectory } from "./plugin-package-temp.utils";
import { createTarStreamExtractor } from "./tar.extractor";
import { createZipEntryHandler } from "./zip.extractor";

const DEFAULT_MAX_UNCOMPRESSED_BYTES = 512 * MIB;
const PLUGIN_ROOT_SEARCH_DEPTH = 3;

const logger = createLogger("PluginPackageExtractor");

/**
 * Runs a staging cleanup without ever replacing the error that ended the
 * operation: a cleanup failure is logged and dropped.
 */
async function cleanupStaging(cleanup: () => Promise<void>): Promise<void> {
	try {
		await cleanup();
	} catch (cleanupError) {
		logger.warn("Failed to remove a plugin package staging directory", { error: cleanupError });
	}
}

interface ExtractedPackage {
	/** Directory inside the extraction root whose root file is `plugin.json`. */
	pluginRoot: string;
	cleanup(): Promise<void>;
}

/**
 * Extracts a zip or (g)zip'd tar archive into `workRoot` (created by the
 * caller). Rejects entry paths that escape the root and refuses to create
 * symlinks/hardlinks. The archive is read and inflated as a stream, so peak
 * memory stays at one chunk instead of the whole compressed archive plus the
 * decompressed payload — shared by plugin packages and the self-update
 * installer, both of which run on small NAS hosts.
 */
export async function extractArchive(
	archivePath: string,
	workRoot: string,
	maxUncompressedBytes = DEFAULT_MAX_UNCOMPRESSED_BYTES,
	signal?: AbortSignal,
): Promise<void> {
	throwIfAborted(signal);

	const reader = Bun.file(archivePath).stream().getReader();
	try {
		const first = await reader.read();
		if (first.done) return;

		const sink = await createArchiveSink(sniffArchiveType(first.value), workRoot, maxUncompressedBytes);
		sink.dispatch(first.value, false);

		let chunks = 1;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;

			// Checked before each write batch, between entries.
			throwIfAborted(signal);
			sink.dispatch(value, false);
			// Decompression and the extractor's file writes are synchronous. Yield
			// periodically so a large package does not freeze HTTP/WebSocket work.
			chunks++;
			if (chunks % 32 === 0) await sleep(0);
		}

		throwIfAborted(signal);
		sink.dispatch(new Uint8Array(0), true);
		sink.finish();
	} finally {
		reader.releaseLock();
	}
}

/**
 * Extracts a zip or (g)zip'd tar archive into a fresh temporary root and
 * locates the plugin directory inside it. The caller owns `cleanup()`.
 */
export async function extractPluginPackage(
	archivePath: string,
	maxUncompressedBytes = DEFAULT_MAX_UNCOMPRESSED_BYTES,
	signal?: AbortSignal,
): Promise<ExtractedPackage> {
	const workRoot = await pluginPackageTempDirectory("reelvault-plugin-extract-");
	try {
		// awaits: sequential — the archive is extracted before its plugin directory is located
		await extractArchiveInWorker(archivePath, workRoot, maxUncompressedBytes, undefined, signal);
		const pluginRoot = await locatePluginDirectory(workRoot);

		return { pluginRoot, cleanup: () => removeTree(workRoot) };
	} catch (error) {
		// The extraction error is the caller's answer; a failed cleanup is only logged.
		await cleanupStaging(() => removeTree(workRoot));
		throw error;
	}
}

/**
 * Extracts the package at `archivePath` and always removes the extraction root
 * afterwards. `run` sees the plugin root. An extraction failure is returned
 * through `onExtractError` when given (dry-run validation), otherwise thrown;
 * failures of `run` itself always propagate.
 */
export async function withExtractedPackageFile<T>(
	archivePath: string,
	run: (pluginRoot: string) => Promise<T>,
	onExtractError?: (error: unknown) => T,
): Promise<T> {
	let extracted: ExtractedPackage;
	try {
		extracted = await extractPluginPackage(archivePath);
	} catch (error) {
		if (onExtractError) return onExtractError(error);
		throw error;
	}

	let result: T;
	try {
		result = await run(extracted.pluginRoot);
	} catch (error) {
		// The work error is the caller's answer; a failed cleanup is only logged.
		await cleanupStaging(() => extracted.cleanup());
		throw error;
	}
	// With no earlier error the cleanup failure is still the caller's answer, as before.
	await extracted.cleanup();

	return result;
}

/** Writes `archive` to a temp file and runs it through {@link withExtractedPackageFile}; the temp file is always removed. */
export async function withExtractedArchive<T>(
	archive: Blob,
	options: { tempPrefix: string; onExtractError?: ((error: unknown) => T) | undefined },
	run: (pluginRoot: string) => Promise<T>,
): Promise<T> {
	const archiveRoot = await pluginPackageTempDirectory("reelvault-plugin-archive-");
	const temporaryPath = join(archiveRoot, `${options.tempPrefix}-${crypto.randomUUID()}.bin`);
	let result: T;
	try {
		// awaits: sequential — the archive is written before it is read for extraction
		await Bun.write(temporaryPath, archive);
		result = await withExtractedPackageFile(temporaryPath, run, options.onExtractError);
	} catch (error) {
		// The operation error is the caller's answer; a failed cleanup is only logged.
		await cleanupStaging(() => removeTree(archiveRoot));
		throw error;
	}
	// With no earlier error the cleanup failure is still the caller's answer, as before.
	await removeTree(archiveRoot);

	return result;
}

function sniffArchiveType(chunk: Uint8Array): "zip" | "gzip" | "tar" {
	if (chunk[0] === 0x52 && chunk[1] === 0x61 && chunk[2] === 0x72 && chunk[3] === 0x21) {
		throw new DomainError("validation", "RAR archives are not supported — repackage the plugin as .zip or .tar.gz", {
			code: "plugin.archive_format_unsupported",
		});
	}

	if (chunk[0] === 0x50 && chunk[1] === 0x4b) return "zip";
	if (chunk[0] === 0x1f && chunk[1] === 0x8b) return "gzip";

	return "tar";
}

/** Decode failures are the archive's fault, not the server's: keep DomainErrors and wrap everything else. */
function archiveFailure(error: unknown): DomainError {
	if (error instanceof DomainError) return error;

	return new DomainError("validation", "Plugin archive could not be decoded", { code: "plugin.archive_invalid", cause: error });
}

/** Wires the sniffed archive type to its streaming decoder; `finish` flushes and rethrows failures. */
async function createArchiveSink(
	mode: "zip" | "gzip" | "tar",
	workRoot: string,
	maxUncompressedBytes: number,
): Promise<{ dispatch(chunk: Uint8Array, final: boolean): void; finish(): void }> {
	if (mode === "zip") {
		// Loaded per install, not at boot; the streaming loop below stays synchronous.
		const { Unzip, UnzipInflate } = await import("fflate");
		let failure: Error | undefined;
		const unzip = new Unzip();
		unzip.register(UnzipInflate);
		unzip.onfile = createZipEntryHandler(workRoot, maxUncompressedBytes, (error) => {
			failure = error;
		});

		return {
			dispatch(chunk, final) {
				if (failure) return;

				try {
					unzip.push(chunk, final);
				} catch (error) {
					failure = archiveFailure(error);
				}
			},
			finish() {
				if (failure) throw failure;
			},
		};
	}

	const tar = createTarStreamExtractor(workRoot, maxUncompressedBytes);
	if (mode === "gzip") {
		const { Gunzip } = await import("fflate");
		const gunzip = new Gunzip();
		gunzip.ondata = (data) => tar.push(data);

		return {
			dispatch: (chunk, final) => {
				try {
					gunzip.push(chunk, final);
				} catch (error) {
					throw archiveFailure(error);
				}
			},
			finish: () => tar.finish(),
		};
	}

	return {
		dispatch: (chunk) => {
			try {
				tar.push(chunk);
			} catch (error) {
				throw archiveFailure(error);
			}
		},
		finish: () => tar.finish(),
	};
}

/** Finds the shallowest directory holding `plugin.json` (zipballs wrap the tree one level down). */
async function locatePluginDirectory(root: string): Promise<string> {
	const queue: Array<{ directory: string; depth: number }> = [{ directory: root, depth: 0 }];
	while (queue.length > 0) {
		const current = queue.shift();
		if (!current) break;

		const entries = await readdir(current.directory, { withFileTypes: true });
		if (entries.some((entry) => entry.isFile() && entry.name === "plugin.json")) return current.directory;

		if (current.depth >= PLUGIN_ROOT_SEARCH_DEPTH) continue;

		for (const entry of entries) {
			if (entry.isDirectory() && !entry.name.startsWith(".")) {
				queue.push({ directory: join(current.directory, entry.name), depth: current.depth + 1 });
			}
		}
	}

	throw new DomainError("validation", "Plugin package does not contain a plugin.json manifest", { code: "plugin.manifest_missing" });
}
