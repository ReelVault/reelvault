import { basename, resolve } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { FFMPEG_FILE_INPUT_ARGS } from "@/integrations/ffmpeg/args/ffmpeg.args";
import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import { fileScannerService } from "@/modules/scanner/disk/file.scanner";
import { scanFindingsRepository } from "@/repositories/libraries/scan-findings.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import type { EnqueueManyOptions } from "@/repositories/workers/worker-jobs/intake.repository";
import { trimAndFilter, unique } from "@/utils/array/array.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { createHash } from "@/utils/crypto/crypto.utils";
import { withDomainError } from "@/utils/errors/domain.errors";
import type { ApplicationContext } from "@/utils/safe-execute/task-context.types";
import { defineWorkerEnqueue } from "@/workers/utils/worker-enqueue.utils";
import { createWorkerDefinition, type WorkerEnqueueOptions } from "@/workers/worker.types";

const MKV_EXTENSION_PATTERN = "[mM][kK][vV]";

/** FFmpeg's messages are stored per finding; a file that fails every frame can print megabytes. */
const MAX_STORED_ERROR_LENGTH = 8_000;

export interface LibraryErrorsCheckData {
	libraries: Array<{ libraryId: string; paths: string[] }>;
}

export interface LibraryErrorsCheckResult {
	scannedFiles: number;
	problematicFiles: number;
}

export function normalizeLibraryPaths(libraryPaths: string[]): string[] {
	return unique(trimAndFilter(libraryPaths), (libraryPath) => resolve(libraryPath)).toSorted();
}

export function createLibraryErrorsCheckDedupeKey(libraryIds: string[]): string {
	return createHash("sha256")
		.update(JSON.stringify(unique(libraryIds).toSorted()))
		.digest("hex");
}

// ─── Worker Definition ────────────────────────────────────────────────────────

export const libraryErrorsCheckWorker = createWorkerDefinition<LibraryErrorsCheckData>(
	"library-errors-check",
	() => serverConfig.workers.definitions.libraryErrorsCheck,
	async ({ data, logger, signal }) => await checkLibraryErrorsTask(data, { signal, logger }),
);

// ─── Task Function ────────────────────────────────────────────────────────────

/**
 * Full-decodes every MKV file of the libraries with FFmpeg. A file FFmpeg prints
 * errors for becomes (or stays) a `decode` finding in the curation queue; once a
 * library is done, its findings this run did not write again are dropped.
 */
export function checkLibraryErrorsTask(data: LibraryErrorsCheckData, context: ApplicationContext): Promise<LibraryErrorsCheckResult> {
	return withDomainError(
		"Library FFmpeg error check failed",
		async () => {
			let scannedFiles = 0;
			let problematicFiles = 0;
			for (const library of data.libraries) {
				context.signal?.throwIfAborted();
				const checked = await checkLibrary(library.libraryId, normalizeLibraryPaths(library.paths), context);
				scannedFiles += checked.scannedFiles;
				problematicFiles += checked.problematicFiles;
			}

			context.logger?.info("Library FFmpeg error check completed", { libraryCount: data.libraries.length, scannedFiles, problematicFiles });

			return { scannedFiles, problematicFiles };
		},
		"libraries.error_check_failed",
	);
}

async function checkLibrary(libraryId: string, libraryPaths: string[], context: ApplicationContext): Promise<LibraryErrorsCheckResult> {
	const runStartedAt = new Date();
	const filePaths = await fileScannerService.scan({
		paths: libraryPaths,
		extensions: [MKV_EXTENSION_PATTERN],
		maxDepth: Number.POSITIVE_INFINITY,
		signal: context.signal,
	});
	const problems: Array<{ filePath: string; errors: string }> = [];

	// Run a small batch of FFmpeg full-decode checks in parallel. Sequential
	// processing one-by-one is the main cause of this task taking hours on
	// large libraries; the batch size derives from measured CPU capacity so
	// weak boxes never run more FFmpeg decodes than they have cores for.
	// awaits: sequential — the imported files are looked up once every decode has finished
	await mapConcurrent(
		filePaths,
		systemResourcesService.getHeavySubprocessConcurrency(),
		async (filePath, index) => {
			context.signal?.throwIfAborted();
			context.logger?.debug("Checking media file for FFmpeg errors", { filePath, fileNumber: index + 1, totalFiles: filePaths.length });

			const errors = (
				await ffMpegService.runToCompletion(["-v", "error", ...FFMPEG_FILE_INPUT_ARGS, "-i", filePath, "-f", "null", "-"], {
					signal: context.signal,
					stdout: "ignore",
				})
			).stderr.trim();
			if (!errors) return;

			problems.push({ filePath, errors });
			context.logger?.warn("FFmpeg errors found in media file", { filePath, errorLength: errors.length });
		},
		context.signal,
	);

	const imported = await mediaRepository.findByLibraryAndPaths({ libraryId, filePaths: problems.map((problem) => problem.filePath) });
	const mediaFileIdByPath = new Map(imported.map((file) => [file.filePath, file.id]));
	// awaits: sequential — the sweep must not drop the findings this run is writing
	await scanFindingsRepository.upsertDerived(
		"decode",
		problems.map((problem) => ({
			libraryId,
			filePath: problem.filePath,
			fileName: basename(problem.filePath),
			reason: "decode_errors",
			mediaFileId: mediaFileIdByPath.get(problem.filePath) ?? null,
			detail: JSON.stringify(problem.errors.slice(0, MAX_STORED_ERROR_LENGTH)),
		})),
	);
	await scanFindingsRepository.removeUnseen("decode", runStartedAt, [libraryId]);

	return { scannedFiles: filePaths.length, problematicFiles: problems.length };
}

// ─── Enqueue Function ─────────────────────────────────────────────────────────

const libraryErrorsCheckEnqueue = defineWorkerEnqueue<LibraryErrorsCheckData>(libraryErrorsCheckWorker.id, (data) => {
	const dedupeKey = createLibraryErrorsCheckDedupeKey(data.libraries.map((library) => library.libraryId));

	return { dedupeKey, reference: { type: "library-errors", id: dedupeKey } };
});

export function enqueueLibraryErrorsCheck(
	data: LibraryErrorsCheckData,
	options: WorkerEnqueueOptions = {},
	intakeOptions?: EnqueueManyOptions,
) {
	return libraryErrorsCheckEnqueue.enqueue(data, options, intakeOptions);
}
