import { chmodSync, type Stats } from "node:fs";
import { chmod, copyFile, lstat, open, rename, statfs } from "node:fs/promises";
import { dirname } from "node:path";

import { file as bunFile, write as bunWrite } from "bun";

import { timeoutSignal } from "@/utils/async/cancellation.utils";
import { PromiseTimeoutError } from "@/utils/async/promise.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { DomainError, errorMessage, fsErrorCode, isMissingFile } from "@/utils/errors/domain.errors";
import { bulkDownloadFetchSession, guardedFetch, sharedDnsCache } from "@/utils/http/url-guard.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { getStorageHealthPort, storageUnavailableError, withStorageHealth } from "@/utils/storage/storage-health.ports";
import { isFiniteNumber, normalizeLower } from "@/utils/types/type.utils";

import { isVideoFile } from "./path.utils";

export async function readFile(path: string, options: "utf8" | "utf-8"): Promise<string>;

export async function readFile(path: string, options?: BufferEncoding | { encoding?: BufferEncoding } | null): Promise<string | Buffer>;

export async function readFile(path: string, options?: BufferEncoding | { encoding?: BufferEncoding } | null): Promise<string | Buffer> {
	const file = bunFile(path);
	const encoding = typeof options === "string" ? options : options?.encoding;
	if (encoding === "utf8" || encoding === "utf-8") {
		return file.text();
	}

	const bytes = await file.bytes();

	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

const logger = createLogger("FileUtils");

/** Normalizes every accepted write payload to bytes for the unchanged-content check. */
function toBuffer(content: string | Buffer | ArrayBuffer | Uint8Array): Buffer {
	if (typeof content === "string") return Buffer.from(content);
	if (content instanceof ArrayBuffer) return Buffer.from(content);
	if (Buffer.isBuffer(content)) return content;

	return Buffer.from(content.buffer, content.byteOffset, content.byteLength);
}

/**
 * Creates a deterministic temp file path for atomic writes (tmp+rename).
 * @param base - The final destination path
 * @param suffix - Appended after the UUID (default ".tmp")
 * @example createTempPath("/data/file.json") → "/data/file.json.<uuid>.tmp"
 * @example createTempPath("/data/file.json", ".source.tmp") → "/data/file.json.<uuid>.source.tmp"
 */
export function createTempPath(base: string, suffix = ".tmp"): string {
	return `${base}.${crypto.randomUUID()}${suffix.startsWith(".") ? suffix : `.${suffix}`}`;
}

/**
 * Runs `produce` against a fresh temp path beside `basePath` and removes the
 * temp file whatever happens. The producer decides whether to promote it with
 * `rename`; cleanup is never the caller's job.
 *
 * `cleanupOnFailureOnly` is for producers that always promote (rename) the
 * temp file on success: the success-path unlink of the already-renamed path is
 * then skipped, and only a failure still deletes, exactly as without the flag.
 */
export async function withTempPath<T>(
	basePath: string,
	suffix: string,
	produce: (tempPath: string) => Promise<T>,
	options?: { cleanupOnFailureOnly?: boolean | undefined },
): Promise<T> {
	const tempPath = createTempPath(basePath, suffix);
	let skipCleanup = false;
	try {
		const result = await produce(tempPath);
		skipCleanup = options?.cleanupOnFailureOnly === true;
		return result;
	} finally {
		if (!skipCleanup) await deleteFile(tempPath);
	}
}

/**
 * Change-detection signature (size + floored mtime) for cache keys that must
 * invalidate when a file is replaced in place.
 */
export function fileStatSignature(stats: { size: number; mtimeMs: number }): string {
	return `${stats.size}:${Math.floor(stats.mtimeMs)}`;
}

/**
 * Cache-key identity of a path from its mtime and size. The path comes first,
 * fields are dash-separated and the mtime is left raw (unfloored) — cache
 * entries compared with these strings depend on that exact byte format.
 */
export function fileCacheKey(path: string, stats: { mtimeMs: number; size: number }): string {
	return `${path}-${stats.mtimeMs}-${stats.size}`;
}

/**
 * The version signature of a path, or an empty string when the file cannot be
 * stat'ed. One call replaces the stat-then-signature pair every cache key
 * needs.
 */
export async function fileVersionSignature(path: string): Promise<string> {
	const stats = await getFileStats(path);

	return stats ? fileStatSignature(stats) : "";
}

const DEFAULT_MAX_DOWNLOAD_BYTES = 20 * MIB;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 15_000;

function exceedsSizeLimit(maxBytes: number): DomainError {
	return new DomainError("validation", `Download exceeds the ${maxBytes} byte limit`, { code: "download.exceeds_size_limit" });
}

interface DownloadOptions {
	/** Hard byte cap enforced while streaming, regardless of what Content-Length claims. @default 20MB */
	maxBytes?: number | undefined;
	timeoutMs?: number | undefined;
	signal?: AbortSignal | undefined;
	/** Accepted Content-Type prefixes, e.g. `["image/", "application/octet-stream"]`. Omit to skip the check. */
	allowedContentTypes?: readonly string[] | undefined;
	/** Runs against the temp file before it's moved into place (e.g. sniff the real file type). */
	validate?: ((temporaryPath: string) => Promise<void>) | undefined;
	onError?: ((error: unknown) => void) | undefined;
	/** Test seam only — replaces the SSRF-guarded production fetcher. */
	fetcher?: ((url: string, init?: { signal?: AbortSignal }) => Promise<Response>) | undefined;
}

/** Options for reading a JSON document. `silent` suppresses the error log when an optional file is absent. */
export interface ReadJsonOptions {
	maxSize?: number | undefined;
	silent?: boolean | undefined;
}

export async function readJsonFile<T>(path: string, options?: ReadJsonOptions | number): Promise<T | null>;

export async function readJsonFile(path: string, options?: ReadJsonOptions | number): Promise<unknown> {
	try {
		const maxSize = typeof options === "number" ? options : options?.maxSize;
		if (maxSize !== undefined) {
			const stats = await bunFile(path)
				.stat()
				.catch(() => null);
			if (!stats) return null;

			if (stats.size > maxSize) {
				logger.warn("JSON file too large", {
					filePath: path,
					sizeMb: Number((stats.size / MIB).toFixed(2)),
					maxSizeMb: maxSize / MIB,
				});

				return null;
			}
		}

		const parsed: unknown = await bunFile(path).json();

		return parsed;
	} catch (error) {
		// Optional files (config.json, ui.json, …) are allowed to be absent.
		const silent = typeof options === "object" && options.silent === true;
		if (silent && isMissingFile(error)) return null;

		logger.error("JSON read error", error, { filePath: path });

		return null;
	}
}

/**
 * Bounded stat. Every caller must survive a dead mount, so the unbounded
 * `bunFile(path).stat()` is never exposed directly: a hung stat would keep the
 * caller (and any slot or mutex it holds) forever.
 */
export async function getFileStats(path: string) {
	try {
		return await statWithTimeout(path);
	} catch (error) {
		// A degraded mount is not a missing file: callers that use `null` to
		// drop a record must see the typed error instead.
		if (error instanceof DomainError && error.code === "storage.unavailable") throw error;

		return null;
	}
}

/**
 * Bounded lstat: the stats of the path itself, without following a link,
 * within the same deadline and degraded-root semantics as {@link getFileStats}
 * — `null` when the path cannot be lstat'ed, `storage.unavailable` when
 * storage is degraded. The raw unbounded `lstat` is never exposed: a hung
 * lstat (dead NFS/CIFS) must wedge the caller no more than a hung stat.
 */
export async function getFileLinkStats(path: string) {
	try {
		return await withStorageHealth(path, (target) => lstat(target), { label: `lstat ${path}` });
	} catch (error) {
		if (error instanceof DomainError && error.code === "storage.unavailable") throw error;

		return null;
	}
}

/**
 * Limits a file that holds secrets to its owner (0600) and a folder that holds such files to its owner (0700).
 * Best effort: a filesystem without POSIX modes (exFAT, some network shares) keeps whatever it has, and a
 * path that is gone is skipped, because a failed hardening step must never stop the file from being used.
 */
const ownerRestrictionWarnings = new MemoryCache<true>({ ttlMs: -1, maxSize: 500, name: "owner-restriction-warnings" });

export function restrictToOwnerSync(path: string, kind: "file" | "directory" = "file"): void {
	try {
		chmodSync(path, kind === "file" ? 0o600 : 0o700);
	} catch (error) {
		// A path that does not exist yet (e.g. a WAL/SHM sidecar before the first write) is not a failure.
		if (fsErrorCode(error) === "ENOENT") return;
		// Warn once per path so a filesystem without POSIX modes does not flood the log on every write.
		if (ownerRestrictionWarnings.get(path) === null) {
			ownerRestrictionWarnings.set(path, true);
			logger.warn("Could not restrict path to owner-only permissions", { path, kind, error: errorMessage(error) });
		}
	}
}

/** Whether `path` is a regular file, within the same deadline as {@link getFileStats}. */
export async function isRegularFile(path: string): Promise<boolean> {
	return (await getFileStats(path))?.isFile() ?? false;
}

/**
 * The stat of a path with a hard deadline: a hung stat (dead NFS/CIFS) must
 * not wedge the caller.
 */
export async function statWithTimeout(path: string): Promise<Stats> {
	return await withStorageHealth(path, (target) => bunFile(target).stat(), { label: `stat ${path}` });
}

/**
 * Bounded `statfs`: the volume figures of a path within the same deadline and
 * degraded-root semantics as {@link statWithTimeout}. Monitoring and health
 * probes read disk space through this, never the raw call — a hung statfs on a
 * dead mount must not wedge the caller (probe or snapshot collection) forever.
 */
export async function statfsWithTimeout(path: string, timeoutMs?: number) {
	return await withStorageHealth(path, (target) => statfs(target), { label: `statfs ${path}`, timeoutMs });
}

/**
 * Existence probe with the same deadline. A degraded root raises
 * `storage.unavailable` instead of answering `false`, so playback and image
 * paths never mistake a dead mount for a deleted file. Callers that can act on
 * "unavailable" without throwing use {@link checkFileExistence}.
 */
export async function fileExists(path: string): Promise<boolean> {
	const health = getStorageHealthPort();
	if (health?.isRootDegraded(path)) throw storageUnavailableError(path);

	return (await checkFileExistence(path)) === "exists";
}

export async function checkFileExistence(path: string): Promise<"exists" | "missing" | "unavailable"> {
	// Fast path: a bounded exists() answers for regular files without building
	// a Stats object. A false answer (missing, a directory, ...) falls through
	// to the stat below, which classifies it exactly as before. A degraded
	// root also goes straight to the stat: its recovery probe stats the root
	// directory, which exists() cannot answer for (false whether the
	// directory is there or not).
	if (getStorageHealthPort()?.isRootDegraded(path) !== true) {
		try {
			if (await withStorageHealth(path, (target) => bunFile(target).exists(), { label: `exists ${path}` })) return "exists";
		} catch (error) {
			// A hung probe reads as unavailable storage, never missing, and must
			// not spend a second deadline in the stat below.
			if (error instanceof PromiseTimeoutError) return "unavailable";
			if (error instanceof DomainError && error.code === "storage.unavailable") return "unavailable";
			// Any other probe failure falls through to the stat classification.
		}
	}

	try {
		await statWithTimeout(path);

		return "exists";
	} catch (error) {
		// A hung stat (dead NFS/CIFS) must read as unreliable storage, never as
		// "missing" — the removal guard purges records on that basis.
		if (error instanceof PromiseTimeoutError) return "unavailable";

		const code = fsErrorCode(error);

		return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unavailable";
	}
}

/**
 * Existence probe for paths that are regular files when present (ffmpeg
 * segments and playlists): a bounded `exists()` instead of a full stat.
 * Semantics otherwise match {@link fileExists} — a degraded root raises
 * `storage.unavailable`, and a probe that times out (dead mount) answers
 * `false` so the caller waits and polls instead of wedging. One divergence:
 * a directory answers `false` here where the stat probe answers `true`, so
 * callers must only pass file paths.
 */
export async function boundedFileExists(path: string): Promise<boolean> {
	const health = getStorageHealthPort();
	if (health?.isRootDegraded(path)) throw storageUnavailableError(path);

	try {
		return await withStorageHealth(path, (target) => bunFile(target).exists(), { label: `exists ${path}` });
	} catch (error) {
		// A hung probe (dead NFS/CIFS) reads as not-yet-there, never as a
		// wedged caller; the timeout was already recorded against storage.
		if (error instanceof PromiseTimeoutError) return false;
		if (error instanceof DomainError && error.code === "storage.unavailable") throw error;

		return false;
	}
}

export async function writeFile(path: string, content: string | object | Buffer | ArrayBuffer | Uint8Array): Promise<boolean> {
	try {
		const isBinary = Buffer.isBuffer(content) || content instanceof ArrayBuffer || content instanceof Uint8Array;
		const data = typeof content === "object" && !isBinary ? JSON.stringify(content, null, 2) : content;

		await bunWrite(path, data);

		return true;
	} catch (error) {
		logger.error("Write error", error, { filePath: path });

		return false;
	}
}

/** Filesystem/platform errors meaning a directory cannot be fsynced here (Windows, some network mounts). */
const DIRECTORY_FSYNC_UNSUPPORTED = new Set(["EISDIR", "EINVAL", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM"]);

async function applyChmod(path: string, mode: number): Promise<void> {
	await chmod(path, mode).catch(() => {
		// Non-POSIX filesystems may not support chmod — the write still succeeded.
	});
}

/** fsyncs one file so its bytes (and mode, when set before this call) survive a power loss. */
async function syncFile(path: string): Promise<void> {
	const handle = await open(path, "r+");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

/** fsyncs a complete file so its bytes survive a power loss before a swap exposes them. */
export async function fsyncFile(path: string): Promise<void> {
	await syncFile(path);
}

/**
 * fsyncs the directory holding `path` so a completed rename itself survives a
 * power loss. Platforms/filesystems that cannot fsync a directory are logged
 * and skipped — the rename still happened — while real failures (e.g. `EIO`)
 * propagate, because silently dropping them would fake the durability asked for.
 */
async function syncContainingDirectory(path: string): Promise<void> {
	try {
		const handle = await open(dirname(path), "r");
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	} catch (error) {
		const code = fsErrorCode(error);
		if (code === undefined || !DIRECTORY_FSYNC_UNSUPPORTED.has(code)) throw error;

		logger.warn("Directory fsync is not supported here; the rename is not power-loss durable", { filePath: path, code });
	}
}

export async function writeFileAtomic(
	path: string,
	content: string | Buffer | ArrayBuffer | Uint8Array,
	options?: {
		chmod?: number | undefined;
		/**
		 * Fsync the temp file before renaming it over `path` and fsync the
		 * containing directory afterwards, so the new bytes survive a power
		 * loss. For manifests/configs/state files — never for caches, where
		 * the extra syncs would dominate the write. @default false
		 */
		durable?: boolean | undefined;
	},
): Promise<void> {
	await withTempPath(
		path,
		".tmp",
		async (temporaryPath) => {
			await bunWrite(temporaryPath, content);
			if (options?.durable === true) {
				if (options.chmod !== undefined) await applyChmod(temporaryPath, options.chmod);
				// awaits: sequential — the temp file's bytes must be on disk before the rename exposes them,
				// and the rename must land before the containing directory is synced
				await syncFile(temporaryPath);
				await rename(temporaryPath, path);
				await syncContainingDirectory(path);
			} else {
				await rename(temporaryPath, path);
				if (options?.chmod !== undefined) await applyChmod(path, options.chmod);
			}
		},
		{ cleanupOnFailureOnly: true },
	);
}

/** Above this size the unchanged-content check is skipped: reading a hostile huge target is worse than a rewrite. */
const MAX_COMPARE_BYTES = 10 * MIB;

export interface WriteFileIfChangedOptions {
	readonly chmod?: number | undefined;
	/** Fsync the replacement (and its `.bak`, when kept) like `writeFileAtomic`'s durable mode. @default false */
	readonly durable?: boolean | undefined;
	/** Refuse to replace an existing target; the caller decides how to report the skip. */
	readonly noOverwrite?: boolean | undefined;
	/** Keep one backup of the previous bytes at `<path>.bak` when they are replaced. */
	readonly backupExisting?: boolean | undefined;
}

export async function writeFileIfChanged(
	path: string,
	content: string | Buffer | ArrayBuffer | Uint8Array,
	options?: WriteFileIfChangedOptions,
): Promise<boolean> {
	const existingStats = await getFileStats(path);
	if (existingStats && options?.noOverwrite === true) return false;

	// A missing or unreadable target is written; a huge one is replaced without
	// buffering it first (atomic rename, not an in-place read/compare). The
	// payload is only encoded to bytes when a compare against the existing
	// bytes is actually needed, so a first write passes it straight through.
	if (existingStats) {
		let previous: Buffer | undefined;
		if (existingStats.size <= MAX_COMPARE_BYTES) {
			const existing = await bunFile(path)
				.arrayBuffer()
				.catch(() => null);
			if (existing) previous = Buffer.from(existing);
			if (previous?.equals(toBuffer(content))) return false;
		}

		if (options?.backupExisting === true) {
			if (previous) await writeFileAtomic(`${path}.bak`, previous, { durable: options.durable });
			else await copyFile(path, `${path}.bak`);
		}
	}

	await writeFileAtomic(path, content, options);

	return true;
}

/** The outcome of one delete attempt: the path is gone, was already gone, or the unlink refused. */
export type DeleteFileOutcome = "deleted" | "missing" | "failed";

/**
 * Deletes one file and reports why a delete did not happen, so a caller that
 * must tell "already gone" from "refused" pays no second stat. The video-file
 * guard lives here; {@link deleteFile} is the boolean view of this outcome.
 */
export async function deleteFileWithOutcome(path: string): Promise<DeleteFileOutcome> {
	if (isVideoFile(path)) {
		logger.warn("Refusing to delete video file", { filePath: path });

		return "failed";
	}

	try {
		await bunFile(path).delete();

		return "deleted";
	} catch (error) {
		return isMissingFile(error) ? "missing" : "failed";
	}
}

export async function deleteFile(path: string): Promise<boolean> {
	return (await deleteFileWithOutcome(path)) === "deleted";
}

export async function downloadFile(url: string, destination: string, options: DownloadOptions = {}): Promise<boolean> {
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
	const timeoutMs = options.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
	const effectiveSignal = timeoutSignal(timeoutMs, options.signal);

	try {
		return await withTempPath(
			destination,
			".tmp",
			async (temporaryPath) => {
				effectiveSignal.throwIfAborted();
				// SSRF guard (audit 2026-09-15): https-only, resolved addresses must be
				// globally routable, redirects re-validated hop by hop. Production
				// downloads ride the bounded bulk session so a multi-host burst does
				// not pin idle sockets in the default 300 s pool, and the shared
				// 60 s DNS cache so a burst against one CDN host resolves it once;
				// a custom fetcher (tests) keeps its own transport untouched.
				let response: Response;
				if (options.fetcher) {
					response = await options.fetcher(url, { signal: effectiveSignal });
				} else {
					response = await guardedFetch(url, { signal: effectiveSignal, session: bulkDownloadFetchSession(), dnsCache: sharedDnsCache() });
				}
				if (!response.ok) throw new DomainError("internal", `HTTP ${response.status}`, { code: "download.http_error" });

				if (options.allowedContentTypes?.length) {
					const contentType = normalizeContentType(response.headers.get("content-type"));
					const isAllowed = options.allowedContentTypes.some((prefix) => contentType.startsWith(prefix));
					if (!isAllowed)
						throw new DomainError("internal", `Unexpected content type: ${contentType || "unknown"}`, {
							code: "download.invalid_content_type",
						});
				}

				const declaredSize = Number(response.headers.get("content-length"));
				if (isFiniteNumber(declaredSize) && declaredSize > maxBytes) {
					throw exceedsSizeLimit(maxBytes);
				}

				if (!response.body) throw new DomainError("internal", "Response has no body", { code: "download.no_body" });

				await streamToFile(response.body, temporaryPath, maxBytes, effectiveSignal);
				if (options.validate) await options.validate(temporaryPath);

				await rename(temporaryPath, destination);

				return true;
			},
			{ cleanupOnFailureOnly: true },
		);
	} catch (error) {
		options.onError?.(error);
		// Caller cancellation (worker abort / rescue) is expected, not a failure.
		if (options.signal?.aborted === true) {
			logger.warn("Download cancelled", { filePath: destination });
		} else {
			logger.error("Download error", error, { filePath: destination });
		}

		return false;
	}
}

export function getBunFile(path: string) {
	return bunFile(path);
}

/**
 * Consumes a response body chunk by chunk while enforcing a hard byte cap, so
 * a hostile or misconfigured server cannot buffer an unbounded payload. The
 * caller decides what to do with each chunk (sink write, hash, decode) and
 * which error an overflow raises; the reader is always released.
 */
export async function consumeStreamBounded(
	body: ReadableStream<Uint8Array>,
	{
		maxBytes,
		onChunk,
		signal,
		overflow,
	}: {
		maxBytes: number;
		onChunk: (chunk: Uint8Array, receivedBytes: number) => void | Promise<void>;
		signal?: AbortSignal | undefined;
		overflow: () => Error;
	},
): Promise<number> {
	const reader = body.getReader();
	let receivedBytes = 0;

	try {
		for (;;) {
			signal?.throwIfAborted();
			const { done, value } = await reader.read();
			if (done) break;

			receivedBytes += value.byteLength;
			if (receivedBytes > maxBytes) throw overflow();

			await onChunk(value, receivedBytes);
		}

		return receivedBytes;
	} finally {
		try {
			await reader.cancel();
		} catch {
			// Reader already cancelled or stream already closed.
		}
	}
}

/** Reads a response body as UTF-8 text, refusing one longer than `maxBytes` instead of buffering it. */
export async function readResponseTextBounded(response: Response, maxBytes: number, overflow: () => Error): Promise<string> {
	if (!response.body) return "";

	const decoder = new TextDecoder();
	let text = "";
	await consumeStreamBounded(response.body, {
		maxBytes,
		onChunk: (chunk) => {
			text += decoder.decode(chunk, { stream: true });
		},
		overflow,
	});

	return text + decoder.decode();
}

/** Streams a response body to disk via Bun's FileSink, enforcing a hard byte cap without buffering the whole file in memory. */
async function streamToFile(body: ReadableStream<Uint8Array>, path: string, maxBytes: number, signal?: AbortSignal): Promise<void> {
	const sink = bunFile(path).writer();

	try {
		// awaits: sequential — the sink is closed only after the body has been written in full
		await consumeStreamBounded(body, {
			maxBytes,
			signal,
			overflow: () => exceedsSizeLimit(maxBytes),
			onChunk: async (value) => {
				await sink.write(value);
			},
		});
		await sink.end();
	} catch (error) {
		try {
			await sink.end();
		} catch {
			// Sink already closed — nothing left to flush.
		}

		throw error;
	}
}

function normalizeContentType(value: string | null): string {
	return normalizeLower(value?.split(";", 1)[0] ?? "");
}
