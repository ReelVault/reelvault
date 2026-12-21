import { progressDurationFits } from "@reelvault/sdk/common/playback-progress.utils";

import { isProgressCompleted } from "./progress.utils";

/** Saved progress shape the compatible-version rule reads. */
interface ProgressDuration {
	duration?: number | null | undefined;
}

export interface ResumeProgress extends ProgressDuration {
	position: number;
	completed: boolean;
}

export interface ProgressResumeDecision {
	completed: boolean;
	resumePositionSeconds: number | null;
}

/** Whole seconds of a record once its completion state is known; null for unwatched, completed or near-end progress. */
function resumeWholeSeconds(progress: ResumeProgress, completed: boolean): number | null {
	if (completed || progress.position <= 0) return null;

	return Math.floor(progress.position);
}

function decideCompatibleResume(progress: ResumeProgress): ProgressResumeDecision {
	const completed = isProgressCompleted(progress);

	return { completed, resumePositionSeconds: resumeWholeSeconds(progress, completed) };
}

/**
 * Completion and resume decision of one progress record for a target media file
 * (`mediaFileDuration`, when known). A null resume position means playback
 * starts from the beginning: unwatched, completed, near-end, or saved for an
 * incompatible runtime.
 */
export function decideProgressResume(
	progress: ResumeProgress | null | undefined,
	mediaFileDuration?: number | null,
): ProgressResumeDecision {
	if (!progress) return { completed: false, resumePositionSeconds: null };

	const decision = decideCompatibleResume(progress);
	if (!progressDurationFits(progress.duration, mediaFileDuration)) {
		return { completed: decision.completed, resumePositionSeconds: null };
	}

	return decision;
}

/** Server-owned resume target of one progress record, or null to start from the beginning. */
export function resumePositionSeconds(progress: ResumeProgress | null | undefined, mediaFileDuration?: number | null): number | null {
	return decideProgressResume(progress, mediaFileDuration).resumePositionSeconds;
}
