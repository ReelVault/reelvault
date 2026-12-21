import type { MediaRecognitionCandidate } from "@reelvault/sdk/plugin";

import type { LibraryPathPolicies } from "@/repositories/libraries/reads.reader";
import { recognitionStrategyForPath, resolveRecognitionStrategy } from "@/services/policies/library-policy.service";
import { PLUGIN_HOOK_NAMES, pluginHookBus } from "@/system/extensions/plugin.hooks";
import { normalizePath } from "@/utils/filesystem/path.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import type { PathContext, RecognitionResult, RecognitionStrategy, RecognitionStrategyName } from "./recognition.types";
import { moviesBasicStrategy } from "./strategies/movies-basic.strategy";
import { moviesCategorizedStrategy } from "./strategies/movies-categorized.strategy";
import { seriesBasicStrategy } from "./strategies/series-basic.strategy";
import { seriesCategorizedStrategy } from "./strategies/series-categorized.strategy";

const logger = createLogger("RecognitionService");

const autoStrategies: readonly RecognitionStrategy[] = [
	seriesCategorizedStrategy, // 1. Try: series / season / file
	seriesBasicStrategy, // 2. Try: series / file (S01E01)
	moviesCategorizedStrategy, // 3. Try: movie / file
	moviesBasicStrategy, // 4. Last resort: bare file
];

/** Every ordering keeps the bare-file fallback except `name_only`, which is folder-agnostic by design. */
const strategyOrders: Record<RecognitionStrategyName, readonly RecognitionStrategy[]> = {
	auto: autoStrategies,
	movies_first: [moviesCategorizedStrategy, moviesBasicStrategy, seriesCategorizedStrategy, seriesBasicStrategy],
	series_first: autoStrategies,
	name_only: [moviesBasicStrategy],
};

export const recognitionService = {
	serviceName: "RecognitionService",
	logger,

	recognize(filePath: string, strategy: RecognitionStrategyName = "auto"): RecognitionResult | null {
		const context = createPathContext(filePath);
		if (!context) return null;

		for (const candidate of strategyOrders[strategy]) {
			const result = candidate.recognize(context);
			if (result) {
				return result;
			}
		}

		logger.warn("No strategy recognized for file", { filePath: context.normalizedPath });

		return null;
	},
};

function createPathContext(filePath: string): PathContext | null {
	const normalizedPath = normalizePath(filePath);
	const parts = normalizedPath.split("/").filter(Boolean);
	if (parts.length === 0) return null;

	return {
		rawPath: filePath,
		normalizedPath,
		parts,
		fileName: parts.at(-1) ?? "",
		parentFolder: parts.at(-2),
		grandParentFolder: parts.at(-3),
	};
}

/**
 * Recognizes a file and lets the `beforeMediaRecognition` plugin hooks correct the
 * candidate; a candidate a hook made invalid (wrong type, blank title, negative or
 * missing numbers) drops the recognition.
 */
export async function recognizeWithPluginHooks(
	filePath: string,
	pathPolicyEntries?: readonly LibraryPathPolicies[],
): Promise<RecognitionResult | null> {
	let strategy: RecognitionStrategyName;
	if (pathPolicyEntries) {
		strategy = recognitionStrategyForPath(pathPolicyEntries, filePath);
	} else {
		strategy = await resolveRecognitionStrategy(filePath);
	}
	const result = recognitionService.recognize(filePath, strategy);
	if (!result) return null;
	if (!pluginHookBus.hasHandlers(PLUGIN_HOOK_NAMES.mediaRecognition)) return result;

	const candidate = await pluginHookBus.run(PLUGIN_HOOK_NAMES.mediaRecognition, {
		type: result.type,
		title: result.identity.title,
		year: result.identity.year,
		season: result.identity.season,
		episode: result.identity.episode,
		episodeEnd: result.identity.episodeEnd,
	});

	if (!isValidRecognitionCandidate(result.type, candidate)) return null;

	return {
		...result,
		identity: {
			title: candidate.title,
			type: candidate.type === "movie" ? "movie" : "episode",
			year: candidate.year,
			season: candidate.season,
			episode: candidate.episode,
			episodeEnd: candidate.episodeEnd,
		},
	};
}

function isValidRecognitionCandidate(type: "movie" | "tv_show", candidate: MediaRecognitionCandidate): boolean {
	// A plugin runs as plain JS in this process, so the replacement's shape is
	// rechecked at runtime instead of trusting the compile-time types: a
	// non-string title must drop the recognition, not throw out of the hook.
	const title: unknown = candidate.title;
	if (candidate.type !== type || typeof title !== "string" || !title.trim()) return false;
	if (!isValidOptionalCount(candidate.year)) return false;
	if (!isValidOptionalCount(candidate.season)) return false;
	if (!isValidOptionalCount(candidate.episode)) return false;
	if (!isValidOptionalCount(candidate.episodeEnd)) return false;
	if (candidate.episode !== undefined && candidate.episodeEnd !== undefined && candidate.episodeEnd < candidate.episode) return false;

	return candidate.type !== "tv_show" || (candidate.season !== undefined && candidate.episode !== undefined);
}

function isValidOptionalCount(value: number | undefined): boolean {
	return value === undefined || (Number.isInteger(value) && value >= 0);
}
