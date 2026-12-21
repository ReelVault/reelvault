import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, open, readdir, rename, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { write } from "bun";

import { PromiseTimeoutError } from "@/utils/async/promise.utils";
import { bulkDownloadFetchSession, closeBulkDownloadFetchSession, sharedDnsCache } from "@/utils/http/url-guard.utils";
import { registerStorageHealthPort, type StorageHealthPort } from "@/utils/storage/storage-health.ports";

import { stubFetch } from "../../../tests/helpers/fetch-stub.helper";
import { removeTree } from "./directory.utils";
import {
	boundedFileExists,
	checkFileExistence,
	consumeStreamBounded,
	deleteFile,
	deleteFileWithOutcome,
	downloadFile,
	fileCacheKey,
	fileExists,
	getFileLinkStats,
	getFileStats,
	isRegularFile,
	restrictToOwnerSync,
	statWithTimeout,
	withTempPath,
	writeFileAtomic,
	writeFileIfChanged,
} from "./file.utils";

const temporaryDirectories: string[] = [];

const originalFetch = globalThis.fetch;

const activeSpies: Array<{ mockRestore(): void }> = [];

afterEach(async () => {
	for (const spy of activeSpies.splice(0)) spy.mockRestore();
	globalThis.fetch = originalFetch;
	sharedDnsCache().delete("8.8.4.4");
	closeBulkDownloadFetchSession();
	await Promise.all(temporaryDirectories.splice(0).map(async (directory) => await removeTree(directory)));
});

/**
 * Spies on the fsync primitive (`FileHandle.sync`) and on every `open` of
 * `node:fs/promises`, so a test can count the syncs a write issues and see
 * which paths they targeted. The probe handle only lends its prototype;
 * FileHandle instances share it, exactly like BunFile's above.
 */
async function spyOnFileSyncs(probePath: string) {
	const probe = await open(probePath, "w");
	await probe.close();
	await rm(probePath, { force: true });
	const handlePrototype: Awaited<ReturnType<typeof open>> = Object.getPrototypeOf(probe);
	const syncSpy = spyOn(handlePrototype, "sync");
	const fsPromises = await import("node:fs/promises");
	const openSpy = spyOn(fsPromises, "open");
	activeSpies.push(syncSpy, openSpy);

	return { syncSpy, openSpy };
}

/** A body made of fixed chunks, so each read boundary is deterministic. */
function bodyOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		},
	});
}

describe("fileCacheKey", () => {
	test("encodes the path, raw mtime and size as a dash-separated identity", () => {
		expect(fileCacheKey("/a/b.js", { mtimeMs: 111, size: 222 })).toBe("/a/b.js-111-222");
		expect(fileCacheKey("/media/movie.mkv", { mtimeMs: 1234.5, size: 4096 })).toBe("/media/movie.mkv-1234.5-4096");
	});
});

describe("consumeStreamBounded", () => {
	test("hands every chunk to the consumer with the running byte count", async () => {
		const received: number[] = [];

		const total = await consumeStreamBounded(bodyOf(new Uint8Array(2), new Uint8Array(3)), {
			maxBytes: 10,
			overflow: () => new Error("overflow"),
			onChunk: (_chunk, receivedBytes) => {
				received.push(receivedBytes);
			},
		});

		expect(total).toBe(5);
		expect(received).toEqual([2, 5]);
	});

	test("fails with the caller's overflow error before handing over the excess chunk", async () => {
		const overflow = new Error("too large");
		const received: number[] = [];

		await expect(
			consumeStreamBounded(bodyOf(new Uint8Array(6), new Uint8Array(6)), {
				maxBytes: 10,
				overflow: () => overflow,
				onChunk: (_chunk, receivedBytes) => {
					received.push(receivedBytes);
				},
			}),
		).rejects.toBe(overflow);
		expect(received).toEqual([6]);
	});

	test("stops before reading when the signal is already aborted, handing over no chunk", async () => {
		const controller = new AbortController();
		const cancellation = new Error("cancelled");
		controller.abort(cancellation);
		const received: number[] = [];

		await expect(
			consumeStreamBounded(bodyOf(new Uint8Array(1)), {
				maxBytes: 10,
				signal: controller.signal,
				overflow: () => new Error("overflow"),
				onChunk: (_chunk, receivedBytes) => {
					received.push(receivedBytes);
				},
			}),
		).rejects.toBe(cancellation);
		expect(received).toEqual([]);
	});
});

describe("writeFileAtomic", () => {
	test("fsyncs the temp file and the containing directory on a durable write", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const target = join(directory, "config.json");
		const { syncSpy, openSpy } = await spyOnFileSyncs(join(directory, "sync-probe"));

		await writeFileAtomic(target, "durable-content", { durable: true });
		const syncCalls = syncSpy.mock.calls.length;
		const openedPaths = openSpy.mock.calls.map(([path]) => String(path));

		expect(await Bun.file(target).text()).toBe("durable-content");
		// The invariant is the syncs themselves: the temp file before the
		// rename, then its containing directory after it.
		expect(syncCalls).toBe(2);
		expect(openedPaths).toHaveLength(2);
		expect(openedPaths[1]).toBe(directory);
		expect(openedPaths[0]?.startsWith(`${target}.`)).toBe(true);
		expect(openedPaths[0]?.endsWith(".tmp")).toBe(true);
	});

	test("issues no fsync when durable is not requested", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const target = join(directory, "cache.json");
		const { syncSpy, openSpy } = await spyOnFileSyncs(join(directory, "sync-probe"));

		await writeFileAtomic(target, "plain-content");
		const syncCalls = syncSpy.mock.calls.length;
		const openCalls = openSpy.mock.calls.length;

		expect(await Bun.file(target).text()).toBe("plain-content");
		expect(await readdir(directory)).toEqual(["cache.json"]);
		expect(syncCalls).toBe(0);
		expect(openCalls).toBe(0);
	});

	test("leaves no temp file when the rename over a directory fails", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const target = join(directory, "occupied");
		await mkdir(target);

		let failure: unknown;
		try {
			await writeFileAtomic(target, "never-lands");
		} catch (error) {
			failure = error;
		}

		expect(failure).toBeInstanceOf(Error);
		expect(await readdir(directory)).toEqual(["occupied"]);
	});
});

describe("writeFileIfChanged", () => {
	test("writes a missing file and skips an identical rewrite", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const target = join(directory, "sidecar.nfo");

		expect(await writeFileIfChanged(target, "same")).toBeTrue();
		expect(await writeFileIfChanged(target, "same")).toBeFalse();
		expect(await Bun.file(target).text()).toBe("same");
	});

	test("rewrites the file when the bytes differ", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const target = join(directory, "sidecar.nfo");
		await writeFileAtomic(target, "before");

		expect(await writeFileIfChanged(target, "after")).toBeTrue();
		expect(await Bun.file(target).text()).toBe("after");
	});

	test("fsyncs the replacement when a durable rewrite changes the bytes", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const target = join(directory, "manifest.json");
		await writeFileAtomic(target, "before");
		const { syncSpy } = await spyOnFileSyncs(join(directory, "sync-probe"));

		expect(await writeFileIfChanged(target, "after", { durable: true })).toBeTrue();
		const syncCalls = syncSpy.mock.calls.length;

		expect(await Bun.file(target).text()).toBe("after");
		expect(syncCalls).toBe(2);
	});
});

describe("writeFileIfChanged payloads", () => {
	test("writes an empty payload to a missing file and skips an identical empty rewrite", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const target = join(directory, "empty.txt");

		expect(await writeFileIfChanged(target, "")).toBeTrue();
		expect(await Bun.file(target).text()).toBe("");
		expect(await writeFileIfChanged(target, "")).toBeFalse();
		expect(await writeFileIfChanged(target, "x")).toBeTrue();
		expect(await Bun.file(target).text()).toBe("x");
		expect(await writeFileIfChanged(target, "")).toBeTrue();
		expect(await Bun.file(target).text()).toBe("");
	});

	test("writes Buffer bytes to a missing file and skips an identical Buffer rewrite", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const target = join(directory, "payload.bin");

		expect(await writeFileIfChanged(target, Buffer.from([0, 1, 2, 255, 254, 10, 13]))).toBeTrue();
		expect([...(await Bun.file(target).bytes())]).toEqual([0, 1, 2, 255, 254, 10, 13]);
		expect(await writeFileIfChanged(target, Buffer.from([0, 1, 2, 255, 254, 10, 13]))).toBeFalse();
		expect(await writeFileIfChanged(target, Buffer.from([0, 1, 2, 255, 254, 10, 12]))).toBeTrue();
		expect([...(await Bun.file(target).bytes())]).toEqual([0, 1, 2, 255, 254, 10, 12]);
	});

	test("writes a Uint8Array view by its viewed bytes and skips an identical rewrite", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const target = join(directory, "view.bin");
		const backing = new Uint8Array([9, 9, 1, 2, 255, 9]);

		expect(await writeFileIfChanged(target, backing.subarray(2, 5))).toBeTrue();
		expect([...(await Bun.file(target).bytes())]).toEqual([1, 2, 255]);
		expect(await writeFileIfChanged(target, new Uint8Array([1, 2, 255]))).toBeFalse();
		expect(await writeFileIfChanged(target, new Uint8Array([1, 2, 254]))).toBeTrue();
		expect([...(await Bun.file(target).bytes())]).toEqual([1, 2, 254]);
	});

	test("writes an ArrayBuffer payload to a missing file and skips an identical Buffer rewrite", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const target = join(directory, "buffer.bin");

		expect(await writeFileIfChanged(target, new Uint8Array([104, 105, 0, 33]).buffer)).toBeTrue();
		expect([...(await Bun.file(target).bytes())]).toEqual([104, 105, 0, 33]);
		expect(await writeFileIfChanged(target, Buffer.from([104, 105, 0, 33]))).toBeFalse();
		expect(await writeFileIfChanged(target, new Uint8Array([104, 105, 0, 34]).buffer)).toBeTrue();
		expect([...(await Bun.file(target).bytes())]).toEqual([104, 105, 0, 34]);
	});

	test("writes a unicode string payload to a missing file and skips an identical rewrite", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const target = join(directory, "unicode.txt");

		expect(await writeFileIfChanged(target, "héllo 🌍 é")).toBeTrue();
		expect(await Bun.file(target).text()).toBe("héllo 🌍 é");
		expect(await writeFileIfChanged(target, "héllo 🌍 é")).toBeFalse();
		expect(await writeFileIfChanged(target, "héllo 🌍 e")).toBeTrue();
		expect(await Bun.file(target).text()).toBe("héllo 🌍 e");
	});

	test("writes a large payload to a missing file and skips an identical large rewrite", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const target = join(directory, "large.txt");
		const largePayload = "L".repeat(102_400);
		const differentPayload = "M".repeat(102_400);

		expect(await writeFileIfChanged(target, largePayload)).toBeTrue();
		expect(await Bun.file(target).text()).toBe(largePayload);
		expect(await writeFileIfChanged(target, largePayload)).toBeFalse();
		expect(await writeFileIfChanged(target, differentPayload)).toBeTrue();
		expect(await Bun.file(target).text()).toBe(differentPayload);
	});

	test("refuses to overwrite an existing file when noOverwrite is set", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const target = join(directory, "sidecar.nfo");

		expect(await writeFileIfChanged(target, "orig", { noOverwrite: true })).toBeTrue();
		expect(await writeFileIfChanged(target, "changed", { noOverwrite: true })).toBeFalse();
		expect(await Bun.file(target).text()).toBe("orig");
		expect(await writeFileIfChanged(target, "orig", { noOverwrite: true })).toBeFalse();
		expect(await Bun.file(target).text()).toBe("orig");
	});
});

describe("withTempPath", () => {
	test("removes the temp file after the producer finishes", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		let tempPath = "";

		const result = await withTempPath(join(directory, "catalog.sqlite"), ".tmp", async (path) => {
			tempPath = path;
			await write(path, "x");

			return 42;
		});

		expect(result).toBe(42);
		expect(await Bun.file(tempPath).exists()).toBeFalse();
	});

	test("keeps the promoted target with no temp file left after a promoting producer succeeds", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const target = join(directory, "catalog.sqlite");
		let tempPath = "";

		const result = await withTempPath(
			target,
			".tmp",
			async (path) => {
				tempPath = path;
				await write(path, "promoted-content");
				await rename(path, target);

				return 42;
			},
			{ cleanupOnFailureOnly: true },
		);

		expect(result).toBe(42);
		expect(await Bun.file(target).text()).toBe("promoted-content");
		expect(await Bun.file(tempPath).exists()).toBeFalse();
		expect(await readdir(directory)).toEqual(["catalog.sqlite"]);
	});

	test("removes the temp file when a promoting producer fails before the rename", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const target = join(directory, "catalog.sqlite");
		const failure = new Error("rebuild failed");
		let tempPath = "";

		await expect(
			withTempPath(
				target,
				".tmp",
				async (path) => {
					tempPath = path;
					await write(path, "never-lands");
					throw failure;
				},
				{ cleanupOnFailureOnly: true },
			),
		).rejects.toBe(failure);

		expect(await Bun.file(tempPath).exists()).toBeFalse();
		expect(await Bun.file(target).exists()).toBeFalse();
		expect(await readdir(directory)).toEqual([]);
	});

	test("keeps the promoted target when a promoting producer fails after the rename", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const target = join(directory, "catalog.sqlite");
		const failure = new Error("directory sync failed");
		let tempPath = "";

		await expect(
			withTempPath(
				target,
				".tmp",
				async (path) => {
					tempPath = path;
					await write(path, "landed-content");
					await rename(path, target);
					throw failure;
				},
				{ cleanupOnFailureOnly: true },
			),
		).rejects.toBe(failure);

		expect(await Bun.file(target).text()).toBe("landed-content");
		expect(await Bun.file(tempPath).exists()).toBeFalse();
		expect(await readdir(directory)).toEqual(["catalog.sqlite"]);
	});

	test("removes the temp file when a non-promoting producer fails", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const target = join(directory, "catalog.sqlite");
		const failure = new Error("probe failed");
		let tempPath = "";

		await expect(
			withTempPath(target, ".tmp", async (path) => {
				tempPath = path;
				await write(path, "never-lands");
				throw failure;
			}),
		).rejects.toBe(failure);

		expect(await Bun.file(tempPath).exists()).toBeFalse();
		expect(await readdir(directory)).toEqual([]);
	});
});

describe("deleteFile", () => {
	test("refuses to remove a video file", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const videoPath = join(directory, "movie.mkv");
		await write(videoPath, "video placeholder");

		expect(await deleteFile(videoPath)).toBe(false);
		expect(await Bun.file(videoPath).exists()).toBeTrue();
	});
});

describe("deleteFileWithOutcome", () => {
	test("reports an existing file as deleted and removes it", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const filePath = join(directory, "artifact.bin");
		await write(filePath, "bytes");

		expect(await deleteFileWithOutcome(filePath)).toBe("deleted");
		expect(await Bun.file(filePath).exists()).toBeFalse();
	});

	test("reports an absent path as missing", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);

		expect(await deleteFileWithOutcome(join(directory, "absent.bin"))).toBe("missing");
	});

	test("reports a refused unlink as failed", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const blockedPath = join(directory, "blocked");
		await mkdir(blockedPath);

		expect(await deleteFileWithOutcome(blockedPath)).toBe("failed");
		expect((await stat(blockedPath)).isDirectory()).toBeTrue();
	});
});

describe("downloadFile", () => {
	test("rejects a download whose declared Content-Length exceeds the default byte limit", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const destination = join(directory, "artifact.bin");
		const errors: unknown[] = [];
		// One byte over the documented 20 MiB default, declared but not actually sent.
		const fetcher = () => Promise.resolve(new Response("ok", { status: 200, headers: { "content-length": "20971521" } }));

		const result = await downloadFile("https://example.invalid/artifact", destination, {
			fetcher,
			onError: (error) => {
				errors.push(error);
			},
		});

		expect(result).toBe(false);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toMatchObject({ category: "validation", code: "download.exceeds_size_limit" });
		expect(await Bun.file(destination).exists()).toBeFalse();
	});

	test("writes the guarded response body fetched through the bounded bulk session", async () => {
		const calls = stubFetch(() => new Response("okdata"));
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const destination = join(directory, "artifact.bin");

		const result = await downloadFile("https://1.1.1.1/artifact", destination);

		expect(result).toBe(true);
		expect(await Bun.file(destination).text()).toBe("okdata");
		expect(await readdir(directory)).toEqual(["artifact.bin"]);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe("https://1.1.1.1/artifact");
		expect(calls[0]?.tls).toEqual({ serverName: "1.1.1.1" });
		expect(calls[0]?.session).toBe(bulkDownloadFetchSession());
		expect(calls[0]?.session).toBeInstanceOf(Bun.FetchSession);
	});

	test("pins a bulk download to the address held in the shared DNS cache for its host", async () => {
		sharedDnsCache().set("8.8.4.4", ["8.8.8.8"]);
		const calls = stubFetch(() => new Response("okdata"));
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const destination = join(directory, "artifact.bin");

		const result = await downloadFile("https://8.8.4.4/artifact", destination);

		expect(result).toBe(true);
		expect(await Bun.file(destination).text()).toBe("okdata");
		expect(calls.map((call) => call.url)).toEqual(["https://8.8.8.8/artifact"]);
	});

	test("does not write a bulk download whose shared DNS cache entry holds a private address", async () => {
		sharedDnsCache().set("8.8.4.4", ["127.0.0.1"]);
		const calls = stubFetch(() => new Response("okdata"));
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const destination = join(directory, "artifact.bin");
		const errors: unknown[] = [];

		const result = await downloadFile("https://8.8.4.4/artifact", destination, {
			onError: (error) => {
				errors.push(error);
			},
		});

		expect(result).toBe(false);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toMatchObject({ category: "validation", code: "download.host_blocked" });
		expect(calls).toEqual([]);
		expect(await Bun.file(destination).exists()).toBeFalse();
	});

	test("does not write a download whose signal is already aborted", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const destination = join(directory, "artifact.bin");
		const controller = new AbortController();
		controller.abort(new Error("cancelled"));
		const fetcher = () => Promise.resolve(new Response("ok", { status: 200 }));

		const result = await downloadFile("https://example.invalid/artifact", destination, { fetcher, signal: controller.signal });

		expect(result).toBe(false);
		expect(await Bun.file(destination).exists()).toBeFalse();
		expect(await readdir(directory)).toEqual([]);
	});
});

describe("isRegularFile", () => {
	test("reports a regular file as a file and a directory or an absent path as not a file", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const present = join(directory, "config.json");
		await write(present, "{}");

		expect(await isRegularFile(present)).toBe(true);
		expect(await isRegularFile(directory)).toBe(false);
		expect(await isRegularFile(join(directory, "missing.json"))).toBe(false);
	});
});

describe("checkFileExistence", () => {
	test("reports exists for a present file and missing for an absent one", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const present = join(directory, "present.txt");
		await write(present, "x");

		expect(await checkFileExistence(present)).toBe("exists");
		expect(await checkFileExistence(join(directory, "missing.txt"))).toBe("missing");
	});

	test("reports missing when the path sits under a regular file", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const present = join(directory, "present.txt");
		await write(present, "x");

		expect(await checkFileExistence(join(present, "child.txt"))).toBe("missing");
	});

	test("reports unavailable, never missing, when stat fails for another reason", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);

		// A name past the filesystem limit fails with ENAMETOOLONG, which says nothing about whether the file exists.
		expect(await checkFileExistence(join(directory, "x".repeat(300)))).toBe("unavailable");
	});

	test("reports exists for a present directory", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);

		expect(await checkFileExistence(directory)).toBe("exists");
		expect(await fileExists(directory)).toBe(true);
	});

	test("reports missing for a dangling symlink whose target is absent", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const linkPath = join(directory, "linked.txt");
		await symlink(join(directory, "absent.txt"), linkPath);

		expect(await checkFileExistence(linkPath)).toBe("missing");
		expect(await fileExists(linkPath)).toBe(false);
	});

	test("reports unavailable, never missing, when a parent directory denies access", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const sealed = join(directory, "sealed");
		await mkdir(sealed);
		const present = join(sealed, "present.txt");
		await write(present, "x");
		await chmod(sealed, 0o000);

		try {
			expect(await checkFileExistence(present)).toBe("unavailable");
			expect(await fileExists(present)).toBe(false);
		} finally {
			await chmod(sealed, 0o755);
		}
	});

	test("reports unavailable when the existence probe times out on a hung mount", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const present = join(directory, "present.txt");
		await write(present, "x");
		const filePrototype: ReturnType<typeof Bun.file> = Object.getPrototypeOf(Bun.file(present));
		const existsSpy = spyOn(filePrototype, "exists");
		activeSpies.push(existsSpy);
		existsSpy.mockImplementation(() => Promise.reject(new PromiseTimeoutError("exists timed out")));

		expect(await checkFileExistence(present)).toBe("unavailable");
		expect(await fileExists(present)).toBe(false);
	});
});

describe("boundedFileExists", () => {
	test("answers true for a present file and false for an absent one", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const present = join(directory, "seg_0.m4s");
		await write(present, "x");

		expect(await boundedFileExists(present)).toBe(true);
		expect(await boundedFileExists(join(directory, "seg_9.m4s"))).toBe(false);
	});

	test("answers false for a directory where the stat probe answers true", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);

		expect(await boundedFileExists(directory)).toBe(false);
		expect(await fileExists(directory)).toBe(true);
	});

	test("answers false for a path nested under a regular file", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const present = join(directory, "seg_0.m4s");
		await write(present, "x");

		expect(await boundedFileExists(join(present, "child.m4s"))).toBe(false);
	});

	test("answers false for an overlong path name", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);

		expect(await boundedFileExists(join(directory, "x".repeat(300)))).toBe(false);
	});

	test("raises storage.unavailable from a degraded root instead of answering false", async () => {
		const root = "/reelvault-no-such-mount";
		registerStorageHealthPort({
			getRootForPath: () => root,
			isRootDegraded: () => true,
			recordFailure: () => undefined,
			recordSuccess: () => undefined,
		});

		try {
			await expect(boundedFileExists(join(root, "seg_0.m4s"))).rejects.toMatchObject({ category: "internal", code: "storage.unavailable" });
		} finally {
			registerStorageHealthPort(undefined);
		}
	});
});

describe("bounded stats on a degraded root", () => {
	afterEach(() => {
		registerStorageHealthPort(undefined);
	});

	function degradedPort(root: string): StorageHealthPort {
		return {
			getRootForPath: () => root,
			isRootDegraded: () => true,
			recordFailure: () => undefined,
			recordSuccess: () => undefined,
		};
	}

	test("checks a degraded root as unavailable so removal keeps its records", async () => {
		const root = "/reelvault-no-such-mount";
		registerStorageHealthPort(degradedPort(root));

		expect(await checkFileExistence(join(root, "movie.mkv"))).toBe("unavailable");
	});

	test("reports exists and missing for files under a root that recovers", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const present = join(directory, "movie.mkv");
		await write(present, "x");
		let degraded = true;
		registerStorageHealthPort({
			getRootForPath: () => directory,
			isRootDegraded: () => degraded,
			recordFailure: () => undefined,
			recordSuccess: () => {
				degraded = false;
			},
		});

		expect(await checkFileExistence(present)).toBe("exists");
		expect(await checkFileExistence(join(directory, "missing.mkv"))).toBe("missing");
	});

	test("reports unavailable when the degraded root itself is absent", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-file-utils-"));
		temporaryDirectories.push(directory);
		const missingRoot = join(directory, "no-such-root");
		let degraded = true;
		registerStorageHealthPort({
			getRootForPath: () => missingRoot,
			isRootDegraded: () => degraded,
			recordFailure: () => undefined,
			recordSuccess: () => {
				degraded = false;
			},
		});

		expect(await checkFileExistence(join(missingRoot, "movie.mkv"))).toBe("unavailable");
	});

	test("raises storage.unavailable from fileExists instead of answering false", async () => {
		const root = "/reelvault-no-such-mount";
		registerStorageHealthPort(degradedPort(root));

		await expect(fileExists(join(root, "movie.mkv"))).rejects.toMatchObject({ category: "internal", code: "storage.unavailable" });
		await expect(statWithTimeout(join(root, "movie.mkv"))).rejects.toMatchObject({
			category: "internal",
			code: "storage.unavailable",
		});
		await expect(getFileStats(join(root, "movie.mkv"))).rejects.toMatchObject({
			category: "internal",
			code: "storage.unavailable",
		});
		await expect(getFileLinkStats(join(root, "movie.mkv"))).rejects.toMatchObject({
			category: "internal",
			code: "storage.unavailable",
		});
	});

	test("returns a link's own stats without following it, and null for a missing path", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-link-stats-"));
		temporaryDirectories.push(directory);
		const filePath = join(directory, "movie.mkv");
		const linkPath = join(directory, "linked.mkv");
		await write(filePath, "movie");
		await symlink(filePath, linkPath);

		const fileStats = await getFileLinkStats(filePath);
		expect(fileStats?.isFile()).toBeTrue();
		expect(fileStats?.size).toBe(5);

		const linkStats = await getFileLinkStats(linkPath);
		expect(linkStats?.isSymbolicLink()).toBeTrue();
		expect(linkStats?.isFile()).toBeFalse();

		expect(await getFileLinkStats(join(directory, "missing.mkv"))).toBeNull();
	});
});

describe("restrictToOwnerSync", () => {
	test("limits a file to its owner and a folder to its owner, and skips a missing path", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-restrict-"));
		temporaryDirectories.push(directory);
		const filePath = join(directory, "secret.sqlite");
		await write(filePath, "secret");
		await chmod(filePath, 0o644);
		await chmod(directory, 0o755);

		restrictToOwnerSync(filePath);
		restrictToOwnerSync(directory, "directory");
		restrictToOwnerSync(join(directory, "missing.sqlite"));

		expect((await stat(filePath)).mode & 0o777).toBe(0o600);
		expect((await stat(directory)).mode & 0o777).toBe(0o700);
	});
});
