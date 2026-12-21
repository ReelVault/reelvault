import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { subtitleVttPathFor } from "@/modules/subtitles/files/subtitle-storage.utils";

import { type MediaCleanupPlan, runMediaCleanupChunked } from "./media-cleanup.cleaner";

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
