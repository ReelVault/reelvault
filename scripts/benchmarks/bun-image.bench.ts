import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fixture, printTable, summarizeLatencies, task } from "benchkit";
import sharp, { type Sharp } from "sharp";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { getImageMetadata, optimizeImageWithInfo, reencodeImage } from "@/integrations/sharp/sharp.actions";
import type { SharpImageOptions } from "@/integrations/sharp/sharp.types";
import { removeTree } from "@/utils/filesystem/directory.utils";

/**
 * Measured A/B: production sharp layer (`sharp.actions`) vs `Bun.Image` (1.4.x)
 * for the operations the server actually performs. The sharp side calls the
 * production functions; the Bun side replicates each operation with the
 * closest `Bun.Image` chain. Known expression gaps (verified against the
 * 1.4.5 runtime): `fit: "cover"` and `position` are not accepted by
 * `resize()` (only `"fill" | "inside"`), `webp()` has no `effort` option
 * (unknown options are silently ignored), and metadata() rejects
 * TIFF/SVG/HEIC/AVIF on Linux. Cover is therefore timed for sharp only.
 *
 * Sources are generated deterministically at run time (trig gradients plus a
 * hashed per-pixel detail term) into a temp dir — no binary fixtures.
 */

export const meta = {
	optIn: true,
	audit: true,
	description: "Bun.Image vs production sharp: metadata, inside-webp, cover-webp, jpeg reencode, event-loop blocking, output quality",
};

const JPEG_REENCODE_QUALITY = 85;
const TICK_MS = 1;

interface BenchSources {
	directory: string;
	jpegPath: string;
	pngPath: string;
	webpPath: string;
	jpegBytes: Buffer;
	pngBytes: Buffer;
	webpBytes: Buffer;
}

/** Deterministic photo-like RGB pixels: smooth gradients, bands, fine detail. */
function photoPixels(width: number, height: number): Buffer {
	const data = Buffer.alloc(width * height * 3);
	for (let y = 0; y < height; y++) {
		const v = y / height;
		for (let x = 0; x < width; x++) {
			const u = x / width;
			const i = (y * width + x) * 3;
			const detail = Math.sin(u * 160 + v * 40) * Math.sin(v * 220 - u * 30);
			const hash = (Math.imul(x, 374761393) + Math.imul(y, 668265263)) >>> 0;
			const grain = ((hash ^ (hash >>> 13)) % 25) - 12;
			data[i] = clampByte(210 - 130 * v + 55 * Math.sin(u * 9 + v * 4) + grain);
			data[i + 1] = clampByte(160 - 60 * v + 70 * Math.cos(u * 6 - v * 11) + detail * 22 + grain);
			data[i + 2] = clampByte(120 + 110 * v + 45 * Math.sin((u + v) * 14) - detail * 18 + grain);
		}
	}

	return data;
}

function clampByte(value: number): number {
	return Math.max(0, Math.min(255, Math.round(value)));
}

const sources = fixture<BenchSources>("bun-image sources", async ({ onCleanup }) => {
	const directory = await mkdtemp(join(tmpdir(), "reelvault-bun-image-"));
	onCleanup(async () => {
		await removeTree(directory);
	});

	const jpegBytes = await sharp(photoPixels(1920, 1080), { raw: { width: 1920, height: 1080, channels: 3 } })
		.jpeg({ quality: 88 })
		.toBuffer();
	const pngBytes = await sharp(photoPixels(1000, 1500), { raw: { width: 1000, height: 1500, channels: 3 } })
		.png()
		.toBuffer();
	const webpBytes = await sharp(photoPixels(500, 750), { raw: { width: 500, height: 750, channels: 3 } })
		.webp({ quality: 82 })
		.toBuffer();

	const jpegPath = join(directory, "photo-1920x1080.jpg");
	const pngPath = join(directory, "poster-1000x1500.png");
	const webpPath = join(directory, "store-500x750.webp");
	await writeFile(jpegPath, jpegBytes);
	await writeFile(pngPath, pngBytes);
	await writeFile(webpPath, webpBytes);

	return { directory, jpegPath, pngPath, webpPath, jpegBytes, pngBytes, webpBytes };
});

// ─── Bun.Image replications of the production operations ────────────────────

function bunMaxPixels(): number {
	return serverConfig.sharp.maxInputPixels;
}

async function bunMetadata(path: string): Promise<string> {
	const metadata = await new Bun.Image(path, { maxPixels: bunMaxPixels() }).metadata();

	return `${metadata.width}x${metadata.height} ${metadata.format}`;
}

async function bunInsideWebp(input: Buffer, width: number, height: number, quality: number): Promise<Buffer> {
	return await new Bun.Image(input, { maxPixels: bunMaxPixels() })
		.resize(width, height, { fit: "inside", withoutEnlargement: true })
		.webp({ quality })
		.buffer();
}

async function bunInsideDetail(input: Buffer, width: number, height: number, quality: number): Promise<string> {
	const image = new Bun.Image(input, { maxPixels: bunMaxPixels() })
		.resize(width, height, { fit: "inside", withoutEnlargement: true })
		.webp({ quality });
	const data = await image.buffer();

	return `${data.length} B ${image.width}x${image.height}`;
}

async function bunJpegReencode(input: Buffer, quality: number): Promise<Buffer> {
	return await new Bun.Image(input, { maxPixels: bunMaxPixels() }).jpeg({ quality }).buffer();
}

async function sharpMetadataDetail(path: string): Promise<string> {
	const metadata = await getImageMetadata(path);

	return `${metadata.width}x${metadata.height} ${metadata.format}`;
}

async function sharpOptimizeDetail(input: Buffer, options: SharpImageOptions): Promise<string> {
	const result = await optimizeImageWithInfo(input, options);

	return `${result.data.length} B ${result.info.width}x${result.info.height}`;
}

// ─── Interleaved sampling (AB/BA rounds share host drift equally) ───────────

interface TimedOperation {
	name: string;
	run: () => Promise<string>;
}

async function sampleInterleaved(
	operations: readonly TimedOperation[],
	warmup: number,
	iterations: number,
): Promise<Map<string, { times: number[]; detail: string }>> {
	const sampled = new Map<string, { times: number[]; detail: string }>();
	for (const operation of operations) sampled.set(operation.name, { times: [], detail: "" });

	for (let round = 0; round < warmup; round++) {
		for (const operation of operations) await operation.run();
	}

	for (let iteration = 0; iteration < iterations; iteration++) {
		const order = iteration % 2 === 0 ? operations : operations.toReversed();
		for (const operation of order) {
			const startedAt = performance.now();
			const detail = await operation.run();
			const entry = sampled.get(operation.name);
			if (entry) {
				entry.times.push(performance.now() - startedAt);
				entry.detail = detail;
			}
		}
	}

	return sampled;
}

function timingRow(name: string, sampled: Map<string, { times: number[]; detail: string }>): string[] {
	const entry = sampled.get(name);
	if (!entry) return [name, "missing"];
	const stats = summarizeLatencies(entry.times);

	return [name, String(stats.count), stats.p50Ms.toFixed(2), stats.p95Ms.toFixed(2), stats.meanMs.toFixed(2), entry.detail];
}

async function timedRows(operations: readonly TimedOperation[], warmup: number, iterations: number): Promise<string[][]> {
	const sampled = await sampleInterleaved(operations, warmup, iterations);
	const rows: string[][] = [];
	for (const name of sampled.keys()) rows.push(timingRow(name, sampled));

	return rows;
}

// ─── 1. Per-operation timings ───────────────────────────────────────────────

task("bun-image: timings", async () => {
	const { jpegPath, pngPath, webpPath, jpegBytes, pngBytes, webpBytes } = await sources();
	const library = serverConfig.images.variants.library;
	const poster = serverConfig.images.variants.poster;
	console.log(
		`\n[bun-image] production effort=${systemResourcesService.getImageEffort()} (getImageEffort), maxInputPixels=${serverConfig.sharp.maxInputPixels}, ` +
			`library=inside ${library.width}x${library.height} q${library.quality}, poster=cover ${poster.width}x${poster.height} q${poster.quality} ` +
			`(attention), jpeg reencode q${JPEG_REENCODE_QUALITY}. Bun.Image.backend=${Bun.Image.backend}\n`,
	);

	const rows: string[][] = [
		...(await timedRows(
			[
				{ name: "metadata jpeg (path) | sharp", run: () => sharpMetadataDetail(jpegPath) },
				{ name: "metadata jpeg (path) | Bun.Image", run: () => bunMetadata(jpegPath) },
				{ name: "metadata png (path) | sharp", run: () => sharpMetadataDetail(pngPath) },
				{ name: "metadata png (path) | Bun.Image", run: () => bunMetadata(pngPath) },
				{ name: "metadata webp (path) | sharp", run: () => sharpMetadataDetail(webpPath) },
				{ name: "metadata webp (path) | Bun.Image", run: () => bunMetadata(webpPath) },
			],
			10,
			60,
		)),
		...(await timedRows(
			[
				{ name: "inside-webp png->library | sharp", run: () => sharpOptimizeDetail(pngBytes, library) },
				{
					name: "inside-webp png->library | Bun.Image",
					run: () => bunInsideDetail(pngBytes, library.width, library.height, library.quality),
				},
			],
			3,
			10,
		)),
		...(await timedRows(
			[
				{ name: "inside-webp jpeg->library | sharp", run: () => sharpOptimizeDetail(jpegBytes, library) },
				{
					name: "inside-webp jpeg->library | Bun.Image",
					run: () => bunInsideDetail(jpegBytes, library.width, library.height, library.quality),
				},
			],
			3,
			10,
		)),
		...(await timedRows([{ name: "cover-webp jpeg->poster | sharp", run: () => sharpOptimizeDetail(jpegBytes, poster) }], 2, 10)),
		[
			"cover-webp jpeg->poster | Bun.Image",
			"unsupported",
			"fit cover/position not expressible (resize accepts fill|inside only)",
			"",
			"",
			"",
		],
		...(await timedRows(
			[
				{
					name: "jpeg-reencode webp->jpeg q85 | sharp",
					run: async () => `${(await reencodeImage(webpBytes, JPEG_REENCODE_QUALITY)).length} B`,
				},
				{
					name: "jpeg-reencode webp->jpeg q85 | Bun.Image",
					run: async () => `${(await bunJpegReencode(webpBytes, JPEG_REENCODE_QUALITY)).length} B`,
				},
			],
			3,
			15,
		)),
	];

	printTable(
		"Bun.Image vs production sharp — ms/op (last-run output in detail)",
		["operation | impl", "n", "p50 ms", "p95 ms", "mean ms", "output"],
		rows,
	);

	return { ok: true };
});

// ─── 2. Output quality (PSNR/MAE vs a lossless reference pipeline) ──────────

interface QualityRow {
	label: string;
	bytes: number;
	dimensions: string;
	mae: string;
	psnr: string;
	identicalToSharp: string;
}

function pixelError(reference: Buffer, candidate: Buffer): { mae: number; psnrDb: number } {
	let absolute = 0;
	let squared = 0;
	for (let i = 0; i < reference.length; i++) {
		const delta = Math.abs((reference[i] ?? 0) - (candidate[i] ?? 0));
		absolute += delta;
		squared += delta * delta;
	}
	const mse = squared / reference.length;

	return { mae: absolute / reference.length, psnrDb: mse === 0 ? Number.POSITIVE_INFINITY : 10 * Math.log10((255 * 255) / mse) };
}

async function rawOf(input: Buffer, build: (image: Sharp) => Sharp): Promise<{ data: Buffer; width: number; height: number }> {
	const { data, info } = await build(sharp(input)).raw().toBuffer({ resolveWithObject: true });

	return { data, width: info.width, height: info.height };
}

async function qualityRows(
	label: string,
	reference: Buffer,
	referenceDims: string,
	sharpOut: Buffer,
	bunOut: Buffer | null,
): Promise<QualityRow[]> {
	const rows: QualityRow[] = [];
	const sharpRaw = await rawOf(sharpOut, (image) => image);
	if (sharpRaw.data.length === reference.length) {
		const sharpError = pixelError(reference, sharpRaw.data);
		rows.push({
			label: `${label} | sharp`,
			bytes: sharpOut.length,
			dimensions: `${sharpRaw.width}x${sharpRaw.height} (ref ${referenceDims})`,
			mae: sharpError.mae.toFixed(3),
			psnr: sharpError.psnrDb === Number.POSITIVE_INFINITY ? "inf" : sharpError.psnrDb.toFixed(2),
			identicalToSharp: "—",
		});
	} else {
		rows.push({
			label: `${label} | sharp`,
			bytes: sharpOut.length,
			dimensions: `${sharpRaw.width}x${sharpRaw.height} (ref ${referenceDims}) MISMATCH`,
			mae: "",
			psnr: "",
			identicalToSharp: "—",
		});
	}

	if (bunOut === null) {
		rows.push({ label: `${label} | Bun.Image`, bytes: 0, dimensions: "unsupported", mae: "", psnr: "", identicalToSharp: "" });

		return rows;
	}

	const bunRaw = await rawOf(bunOut, (image) => image);
	if (bunRaw.data.length !== reference.length) {
		rows.push({
			label: `${label} | Bun.Image`,
			bytes: bunOut.length,
			dimensions: `${bunRaw.width}x${bunRaw.height} (ref ${referenceDims}) MISMATCH`,
			mae: "",
			psnr: "",
			identicalToSharp: bunOut.equals(sharpOut) ? "yes" : "no",
		});

		return rows;
	}
	const bunError = pixelError(reference, bunRaw.data);
	rows.push({
		label: `${label} | Bun.Image`,
		bytes: bunOut.length,
		dimensions: `${bunRaw.width}x${bunRaw.height} (ref ${referenceDims})`,
		mae: bunError.mae.toFixed(3),
		psnr: bunError.psnrDb === Number.POSITIVE_INFINITY ? "inf" : bunError.psnrDb.toFixed(2),
		identicalToSharp: bunOut.equals(sharpOut) ? "yes" : "no",
	});

	return rows;
}

task("bun-image: quality", async () => {
	const { jpegBytes, pngBytes, webpBytes } = await sources();
	const library = serverConfig.images.variants.library;
	const poster = serverConfig.images.variants.poster;
	const rows: QualityRow[] = [];

	const insideReference = await rawOf(pngBytes, (image) =>
		image.rotate().resize({ width: library.width, height: library.height, fit: "inside", withoutEnlargement: true }),
	);
	const insideDims = `${insideReference.width}x${insideReference.height}`;
	rows.push(
		...(await qualityRows(
			"inside-webp png->library",
			insideReference.data,
			insideDims,
			(await optimizeImageWithInfo(pngBytes, library)).data,
			await bunInsideWebp(pngBytes, library.width, library.height, library.quality),
		)),
	);

	const jpegReference = await rawOf(webpBytes, (image) => image.rotate());
	const jpegDims = `${jpegReference.width}x${jpegReference.height}`;
	rows.push(
		...(await qualityRows(
			"jpeg-reencode webp->jpeg",
			jpegReference.data,
			jpegDims,
			await reencodeImage(webpBytes, JPEG_REENCODE_QUALITY),
			await bunJpegReencode(webpBytes, JPEG_REENCODE_QUALITY),
		)),
	);

	// Production cover pre-crops to its own dimensions (see getCoverDimensions),
	// so the lossless reference must target the geometry production produced.
	const coverSharpOut = (await optimizeImageWithInfo(jpegBytes, poster)).data;
	const coverMeta = await sharp(coverSharpOut).metadata();
	const coverReference = await rawOf(jpegBytes, (image) =>
		image
			.rotate()
			.resize({ width: coverMeta.width, height: coverMeta.height, fit: "cover", position: "attention", withoutEnlargement: true }),
	);
	const coverDims = `${coverReference.width}x${coverReference.height}`;
	rows.push(...(await qualityRows("cover-webp jpeg->poster", coverReference.data, coverDims, coverSharpOut, null)));

	printTable(
		"Output quality vs lossless reference (higher PSNR / lower MAE is better)",
		["operation | impl", "bytes", "dimensions", "MAE", "PSNR dB", "identical to sharp"],
		rows.map((row) => [row.label, String(row.bytes), row.dimensions, row.mae, row.psnr, row.identicalToSharp]),
	);

	return { ok: true };
});

// ─── 3. Event-loop blocking under a 1 ms ticker ─────────────────────────────

async function tickerDelaysDuring(runBatch: () => Promise<void>): Promise<{ delays: number[]; wallMs: number }> {
	const delays: number[] = [];
	let expectedAt = performance.now() + TICK_MS;
	const timer = setInterval(() => {
		const now = performance.now();
		delays.push(Math.max(0, now - expectedAt));
		expectedAt = now + TICK_MS;
	}, TICK_MS);
	const startedAt = performance.now();
	try {
		await runBatch();
	} finally {
		clearInterval(timer);
	}

	return { delays, wallMs: performance.now() - startedAt };
}

async function batchOf(operation: () => Promise<unknown>, count: number): Promise<void> {
	for (let index = 0; index < count; index++) await operation();
}

task("bun-image: event-loop blocking", async () => {
	const { jpegPath, jpegBytes, pngBytes, webpBytes } = await sources();
	const library = serverConfig.images.variants.library;
	const poster = serverConfig.images.variants.poster;
	const batchCount = 20;
	const rounds = 2;

	const idle = await tickerDelaysDuring(async () => {
		await new Promise<void>((resolve) => {
			setTimeout(() => resolve(), 600);
		});
	});
	const idleStats = summarizeLatencies(idle.delays);
	console.log(
		`\n[bun-image] idle ticker baseline: ticks=${idleStats.count} p50 delay=${idleStats.p50Ms.toFixed(2)}ms p95=${idleStats.p95Ms.toFixed(2)}ms max=${idleStats.maxMs.toFixed(2)}ms\n`,
	);

	interface BatchKind {
		name: string;
		sharp: () => Promise<unknown>;
		bun: (() => Promise<unknown>) | null;
	}
	const kinds: BatchKind[] = [
		{ name: "metadata jpeg", sharp: () => getImageMetadata(jpegPath), bun: () => bunMetadata(jpegPath) },
		{
			name: "inside-webp png->library",
			sharp: () => optimizeImageWithInfo(pngBytes, library),
			bun: () => bunInsideWebp(pngBytes, library.width, library.height, library.quality),
		},
		{
			name: "jpeg-reencode webp->jpeg",
			sharp: () => reencodeImage(webpBytes, JPEG_REENCODE_QUALITY),
			bun: () => bunJpegReencode(webpBytes, JPEG_REENCODE_QUALITY),
		},
		{ name: "cover-webp jpeg->poster", sharp: () => optimizeImageWithInfo(jpegBytes, poster), bun: null },
	];

	// Warm the JITs, libvips and Bun's worker pool outside the ticker windows.
	for (const kind of kinds) {
		await kind.sharp();
		if (kind.bun) await kind.bun();
	}

	const rows: string[][] = [];
	for (const kind of kinds) {
		const impls: Array<{ label: string; run: (() => Promise<unknown>) | null }> = [
			{ label: "sharp", run: kind.sharp },
			{ label: "Bun.Image", run: kind.bun },
		];
		for (const impl of impls) {
			if (!impl.run) {
				rows.push([`${kind.name} | ${impl.label}`, "unsupported", "", "", "", ""]);
				continue;
			}
			const run = impl.run;
			const delays: number[] = [];
			let wallMs = 0;
			for (let round = 0; round < rounds; round++) {
				const measured = await tickerDelaysDuring(async () => {
					await batchOf(run, batchCount);
				});
				delays.push(...measured.delays);
				wallMs += measured.wallMs;
			}
			const stats = summarizeLatencies(delays);
			rows.push([
				`${kind.name} | ${impl.label}`,
				`${rounds}×${batchCount}`,
				String(stats.count),
				(wallMs / rounds).toFixed(1),
				stats.p95Ms.toFixed(2),
				stats.maxMs.toFixed(2),
			]);
		}
	}

	printTable(
		`Event-loop delay during sequential batches (${batchCount} ops per batch, ${rounds} rounds; 1 ms ticker)`,
		["kind | impl", "ops", "ticks", "wall/batch ms", "delay p95 ms", "delay max ms"],
		rows,
	);

	return { ok: true };
});
