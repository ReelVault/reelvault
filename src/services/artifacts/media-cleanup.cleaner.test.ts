import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { sleep } from "bun";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { subtitleVttPathFor } from "@/modules/subtitles/files/subtitle-storage.utils";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { directoryExists } from "@/utils/filesystem/directory.utils";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { type MediaCleanupPlan, runMediaCleanup, runMediaCleanupChunked } from "./media-cleanup.cleaner";

const prefix = `cleanup-test-${process.pid}`;
const createdPaths: string[] = [];

function seedPlan(label: string): {
	plan: MediaCleanupPlan;
	artifact: string;
	subtitle: string;
	derived: string;
	pathKeyed: string;
	outside: string;
} {
	mkdirSync(serverConfig.paths.artifacts, { recursive: true });
	mkdirSync(serverConfig.paths.subtitles, { recursive: true });

	const artifact = join(serverConfig.paths.artifacts, `${prefix}-${label}.txt`);
	const subtitle = join(serverConfig.paths.subtitles, `${prefix}-${label}.vtt`);
	const subtitleId = `${prefix}-${label}-derived`;
	const derived = join(serverConfig.paths.subtitles, `${subtitleId}.vtt`);
	const mediaFilePath = `/media/${prefix}-${label}.mkv`;
	const pathKeyed = subtitleVttPathFor("global", mediaFilePath, subtitleId);
	const outside = join(serverConfig.paths.artifacts, `${prefix}-${label}-outside.vtt`);
	for (const path of [artifact, subtitle, derived, outside]) {
		writeFileSync(path, "cleanup fixture");
		createdPaths.push(path);
	}
	mkdirSync(dirname(pathKeyed), { recursive: true });
	writeFileSync(pathKeyed, "cleanup fixture");
	createdPaths.push(pathKeyed);

	return {
		plan: {
			artifactStorageKeys: [`${prefix}-${label}.txt`],
			// The outside path and the null are both ignored by the cleaner.
			subtitleFilePaths: [subtitle, outside, null],
			subtitleIds: [subtitleId],
			subtitleMediaFilePaths: [{ subtitleId, mediaFilePath }],
		},
		artifact,
		subtitle,
		derived,
		pathKeyed,
		outside,
	};
}

afterEach(() => {
	for (const path of createdPaths.splice(0)) rmSync(path, { force: true });
});

describe("runMediaCleanupChunked", () => {
	test("deletes one collected page before the next page is read and skips no path", async () => {
		const first = seedPlan("first");
		const second = seedPlan("second");
		const collected: string[] = [];
		const observed: Array<{ collected: string[]; secondArtifactPresent: boolean }> = [];

		async function* plans(): AsyncGenerator<MediaCleanupPlan> {
			// Collecting the next page yields to the event loop before it is read.
			await Promise.resolve();
			collected.push("first");
			yield first.plan;
			await Promise.resolve();
			collected.push("second");
			yield second.plan;
		}

		const counts = await runMediaCleanupChunked(plans(), {
			onPageComplete: () => {
				observed.push({ collected: [...collected], secondArtifactPresent: existsSync(second.artifact) });
			},
		});

		expect(observed).toEqual([
			{ collected: ["first"], secondArtifactPresent: true },
			{ collected: ["first", "second"], secondArtifactPresent: false },
		]);
		expect(counts).toEqual({ artifactStorageKeys: 2, subtitleFilePaths: 2, subtitleIds: 2 });
		expect(existsSync(first.artifact)).toBe(false);
		expect(existsSync(first.subtitle)).toBe(false);
		expect(existsSync(first.derived)).toBe(false);
		expect(existsSync(first.pathKeyed)).toBe(false);
		expect(existsSync(second.artifact)).toBe(false);
		expect(existsSync(second.subtitle)).toBe(false);
		expect(existsSync(second.derived)).toBe(false);
		expect(existsSync(second.pathKeyed)).toBe(false);
		expect(existsSync(first.outside)).toBe(true);
		expect(existsSync(second.outside)).toBe(true);
	});

	test("removes the remaining page after collection fails midway", async () => {
		const first = seedPlan("retry-first");
		const second = seedPlan("retry-second");
		const failure = new Error("next page could not be collected");

		async function* interrupted(): AsyncGenerator<MediaCleanupPlan> {
			yield first.plan;
			await Promise.resolve();
			throw failure;
		}
		await expect(runMediaCleanupChunked(interrupted())).rejects.toBe(failure);
		expect(existsSync(first.artifact)).toBe(false);
		expect(existsSync(second.artifact)).toBe(true);

		async function* remaining(): AsyncGenerator<MediaCleanupPlan> {
			await Promise.resolve();
			yield second.plan;
		}
		const counts = await runMediaCleanupChunked(remaining());

		expect(counts).toEqual({ artifactStorageKeys: 1, subtitleFilePaths: 1, subtitleIds: 1 });
		expect(existsSync(second.artifact)).toBe(false);
		expect(existsSync(second.subtitle)).toBe(false);
		expect(existsSync(second.derived)).toBe(false);
		expect(existsSync(second.pathKeyed)).toBe(false);
	});
});

const realDirectoryExists = directoryExists;

describe("runMediaCleanup sidecar folders", () => {
	test("removes independent sidecar folders concurrently within the cleanup budget", async () => {
		const root = mkdtempSync(join(tmpdir(), "reelvault-cleanup-sidecars-"));
		const folders = Array.from({ length: 6 }, (_, index) => {
			const mediaDirectory = join(root, `library-${index}`);
			const sidecar = join(mediaDirectory, ".reelvault-subtitles");
			mkdirSync(sidecar, { recursive: true });
			writeFileSync(join(sidecar, `sub-${index}.vtt`), "rendition");

			return { mediaDirectory, sidecar };
		});
		let active = 0;
		let peak = 0;
		mockModuleWithRealExports("@/utils/filesystem/directory.utils", {
			directoryExists: async (path: string) => {
				active++;
				peak = Math.max(peak, active);
				try {
					await sleep(10);

					return await realDirectoryExists(path);
				} finally {
					active--;
				}
			},
		});
		const concurrencyStub = stubMethod(systemResourcesService, "getIoConcurrency", () => 4);
		const mediaStub = stubMethod(mediaRepository, "hasMediaFileInDirectory", async () => false);
		try {
			await runMediaCleanup({
				artifactStorageKeys: [],
				subtitleFilePaths: [],
				subtitleMediaFilePaths: folders.map((folder, index) => ({
					subtitleId: `sub-${index}`,
					mediaFilePath: join(folder.mediaDirectory, "movie.mkv"),
				})),
			});
		} finally {
			mediaStub.restore();
			concurrencyStub.restore();
			restoreModuleMocks();
			rmSync(root, { recursive: true, force: true });
		}

		expect(peak).toBe(4);
		for (const folder of folders) expect(existsSync(folder.sidecar)).toBe(false);
	});
});
