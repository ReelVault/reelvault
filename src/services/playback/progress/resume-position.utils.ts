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

/** Whether a saved record's runtime fits the opened file; unknown durations cannot rule a record out. */
function durationFits(savedDuration: number | null | undefined, openedDuration: number | null | undefined): boolean {
	const saved = savedDuration ?? 0;
	const opened = openedDuration ?? 0;

	return saved <= 0 || opened <= 0 || Math.abs(saved - opened) <= 2;
}

/**
 * First saved progress that fits the file being opened. A position saved against
 * a version with a different runtime can look like it is near the end, so an
 * incompatible candidate is dropped instead of being resumed.
 */
export function selectCompatibleProgress<T extends ProgressDuration>(
	candidates: ReadonlyArray<T | null | undefined>,
	mediaFileDuration: number | null | undefined,
): T | null {
	for (const candidate of candidates) {
		if (!candidate) continue;

		if (durationFits(candidate.duration, mediaFileDuration)) return candidate;
	}

	return null;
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
	if (!durationFits(progress.duration, mediaFileDuration)) {
		return { completed: decision.completed, resumePositionSeconds: null };
	}

	return decision;
}

/** Server-owned resume target of one progress record, or null to start from the beginning. */
export function resumePositionSeconds(progress: ResumeProgress | null | undefined, mediaFileDuration?: number | null): number | null {
	return decideProgressResume(progress, mediaFileDuration).resumePositionSeconds;
}
