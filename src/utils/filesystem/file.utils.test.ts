import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { write } from "bun";
import { bulkDownloadFetchSession, closeBulkDownloadFetchSession } from "@/utils/http/url-guard.utils";
import { registerStorageHealthPort, type StorageHealthPort } from "@/utils/storage/storage-health.ports";
import { stubFetch } from "../../../tests/helpers/fetch-stub.helper";
import { removeTree } from "./directory.utils";
import {
	checkFileExistence,
	consumeStreamBounded,
	deleteFile,
	downloadFile,
	fileCacheKey,
	fileExists,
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

afterEach(async () => {
	globalThis.fetch = originalFetch;
	closeBulkDownloadFetchSession();
	await Promise.all(temporaryDirectories.splice(0).map(async (directory) => await removeTree(directory)));
});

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
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe("https://1.1.1.1/artifact");
		expect(calls[0]?.tls).toEqual({ serverName: "1.1.1.1" });
		expect(calls[0]?.session).toBe(bulkDownloadFetchSession());
		expect(calls[0]?.session).toBeInstanceOf(Bun.FetchSession);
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
