import {
	DEFAULT_UPLOAD_SIZE_MB,
	fmtMb,
	httpScenarioMetrics,
	type HttpScenarioResult,
	mbPerSecond,
	printHttpResults,
	printTable,
	runLoadWindow,
	subnetIp,
	suiteArgs,
	summarizeLatencies,
	task,
	toScenarioResult,
} from "benchkit";
import sharp from "sharp";

import { suiteServerFixture } from "./lib/server.fixture";
import type { ManagedServer } from "./lib/server.launcher";

const ROUTE_FILE_MAX_MB = 18;

/** Builds a real high-entropy JPEG image with Gaussian noise so the server's
 * image pipeline performs genuine decode, resize, and WebP re-encoding work. */
async function createBenchmarkImage(sizeMb: number): Promise<File> {
	const clampedMb = Math.max(0.5, Math.min(sizeMb, ROUTE_FILE_MAX_MB));
	const dimension = Math.min(3000, Math.max(800, Math.floor(Math.sqrt((clampedMb * 1024 * 1024) / 1.2))));
	const buffer = await sharp({
		create: {
			width: dimension,
			height: dimension,
			channels: 3,
			background: { r: 255, g: 255, b: 255, alpha: 1 },
			noise: { type: "gaussian", mean: 128, sigma: 40 },
		},
	})
		.jpeg({ quality: 85 })
		.toBuffer();

	return new File([buffer], "benchmark-upload.jpg", { type: "image/jpeg" });
}

async function runUploads(
	server: ManagedServer,
	image: File,
	concurrency: number,
	warmupMs: number,
	durationMs: number,
): Promise<{ latencies: number[]; non2xx: number; requests: number; successes: number; uploadedBytes: number; elapsedMs: number }> {
	const run = await runLoadWindow({
		concurrency,
		warmupMs,
		durationMs,
		work: async (workerIndex) => {
			const form = new FormData();
			form.set("type", workerIndex % 2 === 0 ? "poster" : "backdrop");
			form.set("file", image, `benchmark-${workerIndex}.jpg`);
			try {
				const response = await fetch(`${server.baseUrl}/v1/metadata/meta-0000000/images/upload`, {
					method: "POST",
					headers: { cookie: server.cookie, "x-forwarded-for": subnetIp(79, workerIndex) },
					body: form,
				});
				const ok = response.ok;
				await response.arrayBuffer();

				// A failed upload transferred no accepted payload.
				return ok ? { ok, metrics: { uploadedBytes: image.size } } : { ok };
			} catch {
				return { ok: false };
			}
		},
	});

	return {
		latencies: run.latencies,
		non2xx: run.failures,
		requests: run.requests,
		successes: run.successes,
		uploadedBytes: run.metrics.uploadedBytes ?? 0,
		elapsedMs: run.elapsedMs,
	};
}

export const meta = { description: "Image upload pipeline (multipart ingest & Sharp optimization under concurrency)" };

const args = suiteArgs();

const serverFixture = suiteServerFixture(args);

task("upload: pipeline", async () => {
	const image = await createBenchmarkImage(args.sizeMb || DEFAULT_UPLOAD_SIZE_MB);
	console.log(`[upload] payload: ${fmtMb(image.size)} JPEG (high-entropy)`);

	const server = await serverFixture();

	const results: HttpScenarioResult[] = [];
	let totalUploaded = 0;
	for (const concurrency of args.concurrency) {
		console.log(`[upload] concurrency ${concurrency} (warmup ${args.warmupMs}ms, measure ${args.durationMs}ms)`);
		const run = await runUploads(server, image, concurrency, args.warmupMs, args.durationMs);
		totalUploaded += run.uploadedBytes;
		const stats = summarizeLatencies(run.latencies);
		results.push(
			toScenarioResult({
				name: `image upload c=${concurrency}`,
				stats,
				throughputCount: run.successes,
				elapsedMs: run.elapsedMs > 0 ? run.elapsedMs : args.durationMs,
				errorCount: run.non2xx,
				total: run.requests,
			}),
		);
		printTable(
			`Upload c=${concurrency}`,
			["req/s", "MB/s in", "p50", "p95", "p99", "max", "non-2xx"],
			[
				[
					(run.requests / (args.durationMs / 1000)).toFixed(2),
					mbPerSecond(run.uploadedBytes, args.durationMs).toFixed(2),
					`${stats.p50Ms.toFixed(0)}ms`,
					`${stats.p95Ms.toFixed(0)}ms`,
					`${stats.p99Ms.toFixed(0)}ms`,
					`${stats.maxMs.toFixed(0)}ms`,
					String(run.non2xx),
				],
			],
		);
	}

	console.log(`[upload] total uploaded: ${fmtMb(totalUploaded)}`);
	printHttpResults(results);

	return { ok: true, data: { metrics: httpScenarioMetrics(results) } };
});
