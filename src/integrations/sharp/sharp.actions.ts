import type { ImageQuality } from "@reelvault/sdk/common";
import type { Sharp } from "sharp";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { createSemaphore } from "@/utils/async/promise.utils";

import type { SharpImageOptions } from "./sharp.types";

type SharpFactory = typeof import("sharp").default;

let sharpPromise: Promise<SharpFactory> | undefined;

/** libvips (~30 MB RSS) loads on the first image operation, not at boot. */
function loadSharp(): Promise<SharpFactory> {
	// The promise is the once-guard: every later operation reuses the loaded
	// module instead of paying the dynamic import again.
	sharpPromise ??= initializeSharp();

	return sharpPromise;
}

/** One-time import and libvips configuration, kept inside the memoized promise. */
async function initializeSharp(): Promise<SharpFactory> {
	try {
		const { default: sharp } = await import("sharp");

		// Disable libvips operation/file cache to prevent memory ballooning during batch processing
		sharp.cache(false);
		// Limit internal libvips worker threads to 1 per operation to prevent glibc malloc arena fragmentation
		sharp.concurrency(1);
		sharp.simd(true);

		return sharp;
	} catch (error) {
		// A failed load is not cached for the process lifetime: concurrent callers
		// shared this one attempt, and the next operation retries the import.
		sharpPromise = undefined;
		throw error;
	}
}

const sharpSemaphore = createSemaphore(() => systemResourcesService.getSharpConcurrency());

interface Dimensions {
	width: number;
	height: number;
}

export async function getImageMetadata(filePath: string, priority = false) {
	const sharp = await loadSharp();
	const operation = () => sharp(filePath, { limitInputPixels: serverConfig.sharp.maxInputPixels, failOn: "error" }).metadata();

	// Request-path callers (uploads, single replacements) take the priority
	// lane; bulk pipeline work keeps FIFO order behind them.
	if (priority) return await sharpSemaphore.runPriority(operation);

	return await sharpSemaphore.run(operation);
}

async function getCoverDimensions(input: Sharp, targetWidth: number, targetHeight: number): Promise<Dimensions> {
	const metadata = await input.metadata();

	const sourceWidth = metadata.autoOrient.width;
	const sourceHeight = metadata.autoOrient.height;
	if (!(sourceWidth && sourceHeight)) {
		// Degenerate metadata — fall back to the requested rect instead of
		// producing NaN geometry that 500s an otherwise fine image.
		return { width: targetWidth, height: targetHeight };
	}

	const targetRatio = targetWidth / targetHeight;
	const sourceRatio = sourceWidth / sourceHeight;

	const cropWidth = sourceRatio > targetRatio ? Math.floor(sourceHeight * targetRatio) : sourceWidth;
	const cropHeight = sourceRatio > targetRatio ? sourceHeight : Math.floor(sourceWidth / targetRatio);
	const scale = Math.min(1, targetWidth / cropWidth, targetHeight / cropHeight);

	return {
		width: Math.max(1, Math.floor(cropWidth * scale)),
		height: Math.max(1, Math.floor(cropHeight * scale)),
	};
}

/**
 * Loads sharp, takes the shared semaphore and creates the input pipeline with
 * the project's decode options. The caller supplies only the encoder chain.
 */
async function withSharp<T>(
	input: Buffer | string,
	signal: AbortSignal | undefined,
	run: (image: Sharp) => Promise<T>,
	priority = false,
): Promise<T> {
	throwIfAborted(signal);

	const sharp = await loadSharp();
	const operation = () => run(sharp(input, { limitInputPixels: serverConfig.sharp.maxInputPixels, failOn: "error" }));

	if (priority) return await sharpSemaphore.runPriority(operation, signal);

	return await sharpSemaphore.run(operation, signal);
}

export interface OptimizedImageResult {
	data: Buffer;
	info: {
		format: string;
		width: number;
		height: number;
		size: number;
	};
}

export async function optimizeImageWithInfo(
	input: Buffer | string,
	options: SharpImageOptions,
	signal?: AbortSignal,
	priority = false,
): Promise<OptimizedImageResult> {
	return await withSharp(
		input,
		signal,
		async (sharpInput) => {
			const { fit = "inside", withoutEnlargement = true } = options;

			let dimensions: Dimensions | null = null;
			if (fit === "cover" && options.height !== null && withoutEnlargement) {
				dimensions = await getCoverDimensions(sharpInput, options.width, options.height);
			}

			let pipeline = sharpInput.rotate();
			pipeline = pipeline.resize({
				width: dimensions?.width ?? options.width,
				height: dimensions?.height ?? options.height ?? undefined,
				fit,
				position: options.position,
				withoutEnlargement,
			});

			throwIfAborted(signal);
			const { data, info } = await pipeline
				// Effort resolves from measured CPU capacity — slow cores trade a
				// slightly larger file for far less encode time on this inline path.
				.webp({ quality: options.quality, effort: options.effort ?? systemResourcesService.getImageEffort() })
				.toBuffer({ resolveWithObject: true });

			return {
				data,
				info: {
					format: info.format,
					width: info.width,
					height: info.height,
					size: info.size,
				},
			};
		},
		priority,
	);
}

export async function optimizeImage(
	input: Buffer | string,
	options: SharpImageOptions,
	signal?: AbortSignal,
	priority = false,
): Promise<Buffer> {
	const result = await optimizeImageWithInfo(input, options, signal, priority);

	return result.data;
}

/** Container conversion of an already-sized image (webp store variant → jpeg
 * for sidecar artwork export). No resize — only the codec changes. */
export async function reencodeImage(input: Buffer | string, quality: ImageQuality, signal?: AbortSignal): Promise<Buffer> {
	return await withSharp(input, signal, async (sharpInput) => await sharpInput.rotate().jpeg({ quality }).toBuffer());
}
