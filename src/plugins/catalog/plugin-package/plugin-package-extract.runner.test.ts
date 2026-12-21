import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { strToU8, zipSync } from "fflate";

import { serverConfig } from "@/config/server/server.config";
import { CancellationError } from "@/utils/async/cancellation.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { removeTree } from "@/utils/filesystem/directory.utils";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { checkPropertyAsync, custom } from "../../../../tests/helpers/property.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { extractArchive, extractPluginPackage } from "./extract.extractor";
import { extractArchiveInWorker } from "./plugin-package-extract.runner";

const MAX_BYTES = 64 * 1024 * 1024;
const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map(async (directory) => await removeTree(directory)));
});

test("extracts the exact archive bytes when the caller's signal is not aborted", async () => {
	const data = strToU8("exact bytes from the archive");
	const archivePath = await writeArchive(
		new Uint8Array(
			zipSync({
				"org.example.exact/plugin.json": strToU8('{"id":"org.example.exact"}'),
				"org.example.exact/data.bin": data,
			}),
		),
	);
	const workRoot = await tempWorkRoot();
	const controller = new AbortController();

	await extractArchiveInWorker(archivePath, workRoot, MAX_BYTES, undefined, controller.signal);

	expect(readFileSync(join(workRoot, "org.example.exact", "data.bin"))).toEqual(Buffer.from(data));
	expect(readFileSync(join(workRoot, "org.example.exact", "plugin.json"), "utf8")).toBe('{"id":"org.example.exact"}');
});

test("refuses to start extracting when the caller's signal is already aborted", async () => {
	const archivePath = await writeArchive(new Uint8Array(zipSync({ "org.example.exact/plugin.json": strToU8("{}") })));
	const workRoot = await tempWorkRoot();
	const controller = new AbortController();
	controller.abort();

	await expect(extractArchiveInWorker(archivePath, workRoot, MAX_BYTES, undefined, controller.signal)).rejects.toBeInstanceOf(
		CancellationError,
	);
	expect(readdirSync(workRoot)).toEqual([]);
});

test("stops the worker-body extraction loop when its signal aborts", async () => {
	const archivePath = await writeManyEntryArchive();
	const workRoot = await tempWorkRoot();
	const controller = new AbortController();
	const pending = extractArchive(archivePath, workRoot, MAX_BYTES, controller.signal);

	await waitFor(() => existsSync(join(workRoot, "org.example.many", "file-0.bin")), 5000);
	const abortedAt = performance.now();
	controller.abort();
	await expect(pending).rejects.toBeInstanceOf(CancellationError);

	expect(performance.now() - abortedAt).toBeLessThan(100);
});

test("stops extracting a plugin package when the caller aborts and removes the partial tree", async () => {
	const archivePath = await writeManyEntryArchive();
	const stagingRoot = join(serverConfig.paths.tasks, "plugin-packages");
	await mkdir(stagingRoot, { recursive: true });
	const before = new Set(await readdir(stagingRoot));
	const controller = new AbortController();
	const pending = extractPluginPackage(archivePath, MAX_BYTES, controller.signal);

	await waitFor(
		() =>
			readdirSync(stagingRoot).some(
				(entry) => !before.has(entry) && existsSync(join(stagingRoot, entry, "org.example.many", "file-0.bin")),
			),
		5000,
	);
	const abortedAt = performance.now();
	controller.abort();
	await expect(pending).rejects.toBeInstanceOf(CancellationError);

	expect(performance.now() - abortedAt).toBeLessThan(100);
	expect((await readdir(stagingRoot)).filter((entry) => !before.has(entry))).toEqual([]);
});

test("deadline timer is unref'd while an extraction is pending", async () => {
	// `hasRef()` is Bun's observable timer state: a ref'd timer keeps the
	// process alive until it fires or is cleared, so this is the invariant
	// itself, not a call count. The sentinel delay identifies the runner's
	// deadline timer among any the runtime creates while the stub is installed.
	const DEADLINE_MS = 61_003;
	const archivePath = await writeArchive(new Uint8Array(zipSync({ "org.example.timed/plugin.json": strToU8("{}") })));
	const workRoot = await tempWorkRoot();
	const realSetTimeout = globalThis.setTimeout;
	const timers: Array<{ delay: number | undefined; timer: Timer }> = [];
	const stub = stubMethod(globalThis, "setTimeout", (...args: Parameters<typeof realSetTimeout>) => {
		const timer = realSetTimeout(...args);
		timers.push({ delay: args[1], timer });

		return timer;
	});

	try {
		const pending = extractArchiveInWorker(archivePath, workRoot, MAX_BYTES, DEADLINE_MS);
		const deadlineTimers = timers.filter(({ delay }) => delay === DEADLINE_MS);
		expect(deadlineTimers).toHaveLength(1);
		expect(deadlineTimers[0]?.timer.hasRef()).toBe(false);
		await pending;
	} finally {
		stub.restore();
	}
});

test("arbitrary bytes never escape the work root and fail as a domain error", async () => {
	await checkPropertyAsync(
		custom((random) => {
			const magic = [[], [0x50, 0x4b, 3, 4], [0x1f, 0x8b, 8]][Math.floor(random() * 3)] ?? [];
			const length = Math.floor(random() * 256);

			return new Uint8Array([...magic, ...Array.from({ length }, () => Math.floor(random() * 256))]);
		}),
		async (bytes) => {
			const root = await mkdtemp(join(tmpdir(), "reelvault-extract-fuzz-"));
			temporaryDirectories.push(root);
			const workRoot = join(root, "work");
			await mkdir(workRoot);
			const archivePath = join(root, "package.bin");
			await Bun.write(archivePath, new Blob([bytes]));
			const outcome = await extractArchive(archivePath, workRoot, 1024 * 1024).then(
				() => "resolved",
				(error: unknown) => (error instanceof DomainError ? error.code : `raw: ${String(error)}`),
			);
			// Whatever the bytes claim, the answer is a clean outcome or a domain error with a
			// known archive code - never a raw decoder error.
			expect(["resolved", "plugin.archive_invalid", "plugin.archive_truncated"]).toContain(outcome);
			// Nothing may be written beside the archive or the work root, whatever the bytes claimed.
			expect(await readdir(root)).toEqual(["package.bin", "work"]);
		},
		{ runs: 25, seed: 0x41524348 },
	);
});

async function writeArchive(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "reelvault-extract-runner-test-"));
	temporaryDirectories.push(directory);
	const archivePath = join(directory, "package.bin");
	await Bun.write(archivePath, new Blob([bytes]));

	return archivePath;
}

async function writeManyEntryArchive(): Promise<string> {
	const payload = strToU8("x".repeat(1024));
	const entries: Record<string, Uint8Array> = {};
	for (let index = 0; index < 20_000; index++) entries[`org.example.many/file-${index}.bin`] = payload;

	return await writeArchive(new Uint8Array(zipSync(entries, { level: 0 })));
}

async function tempWorkRoot(): Promise<string> {
	const workRoot = await mkdtemp(join(tmpdir(), "reelvault-extract-runner-work-"));
	temporaryDirectories.push(workRoot);

	return workRoot;
}
