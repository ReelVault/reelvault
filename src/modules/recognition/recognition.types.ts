import type { MediaIdentity } from "@reelvault/sdk/common";

export interface PathContext {
	readonly rawPath: string;
	readonly normalizedPath: string;
	readonly parts: readonly string[];
	readonly fileName: string;
	readonly parentFolder?: string | undefined;
	readonly grandParentFolder?: string | undefined;
}

export interface RecognitionResult {
	type: "movie" | "tv_show";
	identity: MediaIdentity;
}

export interface RecognitionStrategy {
	recognize(context: PathContext): RecognitionResult | null;
}

/** Path/library policy values that select a recognition ordering. */
export type RecognitionStrategyName = "auto" | "movies_first" | "series_first" | "name_only";
