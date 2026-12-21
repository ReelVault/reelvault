/**
 * Background image I/O sweeps: adoption scan (manifest read + per-file
 * stat/hash + DB lookups) and the orphan purge (scan + unlink), each over
 * 200 files of ~100 KiB.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { fmtMs, metric, printTable, summarizeLatencies, task } from "benchkit";

import { serverConfig } from "@/config/server/server.config";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { imageMaintenanceService } from "@/modules/images/image-maintenance.service";
import { scanImagesForAdoption } from "@/services/images/image-adoption.service";
import { type ImageManifestEntry, resolveImageManifestPath, serializeImageManifest } from "@/services/images/image-manifest.utils";
import { createHash } from "@/utils/crypto/crypto.utils";
import { createDirectory, removeTree } from "@/utils/filesystem/directory.utils";
import { normalizePath } from "@/utils/filesystem/path.utils";
import { createImageStableKey } from "@/utils/images/image-storage.utils";

export const meta = { description: "Image adoption scan and orphan purge over 200 x 100 KiB files" };

const FILE_COUNT = 200;
const FILE_BYTES = 100 * 1024;
const SAMPLES = 5;
const OWNER = "images-io-bench-owner";

databaseFactory.migrate();

async function writeOrphanFiles(root: string): Promise<void> {
	const postersDir = join(root, "posters");
	await createDirectory(postersDir);
	for (let index = 0; index < FILE_COUNT; index++) {
		await writeFile(join(postersDir, `orphan-${index}.webp`), Buffer.alloc(FILE_BYTES, 7));
	}
}

task("images-io: adoption scan (dry run)", async () => {
	const originalImagesPath = serverConfig.paths.images;
	const root = await mkdtemp(join(tmpdir(), "reelvault-images-io-adoption-"));
	serverConfig.paths.images = root;
	try {
		const postersDir = join(root, "posters");
		await createDirectory(postersDir);
		const entries: ImageManifestEntry[] = [];
		for (let index = 0; index < FILE_COUNT; index++) {
			const bytes = Buffer.alloc(FILE_BYTES, index & 0xff);
			const blobPath = join(postersDir, `blob-${index}.webp`);
			await writeFile(blobPath, bytes);
			const sourceHash = createHash("sha256").update(bytes).digest("hex");
			const imageType = `poster-${index}`;
			entries.push({
				imageType,
				stableKey: createImageStableKey({ ownerStableKey: OWNER, imageType, sourceHash }),
				sourceHash,
				localPath: normalizePath(blobPath),
				contentType: "image/webp",
				width: 320,
				height: 240,
				fileSize: FILE_BYTES,
			});
		}
		const manifestPath = resolveImageManifestPath(root, OWNER);
		await createDirectory(dirname(manifestPath));
		await writeFile(manifestPath, serializeImageManifest({ version: 1, ownerStableKey: OWNER, entries }));

		const warmup = await scanImagesForAdoption({ dryRun: true });
		if (warmup.totals.adopted !== FILE_COUNT) throw new Error(`expected ${FILE_COUNT} adoptable, got ${JSON.stringify(warmup.totals)}`);

		const samples: number[] = [];
		for (let sample = 0; sample < SAMPLES; sample++) {
			const startedAt = performance.now();
			const result = await scanImagesForAdoption({ dryRun: true });
			samples.push(performance.now() - startedAt);
			if (result.totals.adopted !== FILE_COUNT) throw new Error(`expected ${FILE_COUNT} adoptable, got ${JSON.stringify(result.totals)}`);
		}

		const stats = summarizeLatencies(samples);
		printTable(
			`Adoption scan dry run (${FILE_COUNT} files x ${FILE_BYTES / 1024} KiB, ${SAMPLES} samples)`,
			["files", "MiB", "p50", "mean", "p95", "min", "samples ms"],
			[
				[
					String(FILE_COUNT),
					String((FILE_COUNT * FILE_BYTES) / 1024 / 1024),
					fmtMs(stats.p50Ms),
					fmtMs(stats.meanMs),
					fmtMs(stats.p95Ms),
					fmtMs(Math.min(...samples)),
					samples.map((v) => v.toFixed(1)).join(", "),
				],
			],
		);

		return { ok: true, data: { metrics: { "adoption scan p50 ms": metric(stats.p50Ms, false) } } };
	} finally {
		serverConfig.paths.images = originalImagesPath;
		await removeTree(root);
	}
});

task("images-io: orphan purge", async () => {
	const originalImagesPath = serverConfig.paths.images;
	const root = await mkdtemp(join(tmpdir(), "reelvault-images-io-purge-"));
	serverConfig.paths.images = root;
	try {
		const measureOnce = async (): Promise<number> => {
			await writeOrphanFiles(root);
			const startedAt = performance.now();
			const result = await imageMaintenanceService.purgeOrphanedImages({ minAgeMs: 0 });
			const wallMs = performance.now() - startedAt;
			if (result.deletedCount !== FILE_COUNT) throw new Error(`expected ${FILE_COUNT} deletions, got ${result.deletedCount}`);
			return wallMs;
		};

		await measureOnce();
		const samples: number[] = [];
		for (let sample = 0; sample < SAMPLES; sample++) samples.push(await measureOnce());

		const stats = summarizeLatencies(samples);
		printTable(
			`Orphan purge (${FILE_COUNT} files x ${FILE_BYTES / 1024} KiB, ${SAMPLES} samples)`,
			["files", "MiB", "p50", "mean", "p95", "min", "samples ms"],
			[
				[
					String(FILE_COUNT),
					String((FILE_COUNT * FILE_BYTES) / 1024 / 1024),
					fmtMs(stats.p50Ms),
					fmtMs(stats.meanMs),
					fmtMs(stats.p95Ms),
					fmtMs(Math.min(...samples)),
					samples.map((v) => v.toFixed(1)).join(", "),
				],
			],
		);

		return { ok: true, data: { metrics: { "orphan purge p50 ms": metric(stats.p50Ms, false) } } };
	} finally {
		serverConfig.paths.images = originalImagesPath;
		await removeTree(root);
	}
});
