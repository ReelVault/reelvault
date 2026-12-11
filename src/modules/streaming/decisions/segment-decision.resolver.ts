import { SEGMENT_TYPES, type SegmentMode, type SegmentType } from "@/config/definitions/markers.definitions";
import { serverConfig } from "@/config/server/server.config";
import { DomainError } from "@/utils/errors/domain.errors";

export type SegmentModes = Record<SegmentType, SegmentMode>;

export interface LegacySegmentPreferences {
	autoSkipIntro?: boolean | null | undefined;
	autoSkipCredits?: boolean | null | undefined;
	autoSkipRecap?: boolean | null | undefined;
}

export interface SegmentAction {
	mode: SegmentMode;
	/** The player jumps past the segment without asking. */
	autoSkip: boolean;
	/** The player offers the skip (a tick on the progress bar). */
	offer: boolean;
}

export interface SegmentDecision extends SegmentAction {
	markerId: string;
	type: SegmentType;
}

export interface SegmentDecisionPayload {
	modes: SegmentModes;
	segments: SegmentDecision[];
}

function isSegmentType(type: string): type is SegmentType {
	return (SEGMENT_TYPES as readonly string[]).includes(type);
}

function assertSegmentType(type: string): SegmentType {
	if (!isSegmentType(type)) {
		throw new DomainError("validation", `Unknown segment type: ${type}`, { code: "stream.segment_type_invalid" });
	}

	return type;
}

/**
 * Unset modes keep the old profile behaviour: the three autoSkip preferences
 * decide intro/credits/recap, every other kind stays offered but never skipped.
 */
function legacyMode(type: SegmentType, preferences: LegacySegmentPreferences): SegmentMode {
	if (type === "intro") return preferences.autoSkipIntro ? "auto" : "ask";
	if (type === "credits") return preferences.autoSkipCredits ? "auto" : "ask";
	if (type === "recap") return preferences.autoSkipRecap ? "auto" : "ask";

	return "ask";
}

function modeFor(type: SegmentType, preferences: LegacySegmentPreferences): SegmentMode {
	return serverConfig.markers.segmentMode[type] || legacyMode(type, preferences);
}

export function resolveSegmentModes(preferences: LegacySegmentPreferences = {}): SegmentModes {
	return {
		intro: modeFor("intro", preferences),
		credits: modeFor("credits", preferences),
		recap: modeFor("recap", preferences),
		preview: modeFor("preview", preferences),
		chapter: modeFor("chapter", preferences),
		highlight: modeFor("highlight", preferences),
	};
}

/**
 * A user-requested skip is forced: explicit seeks and skip clicks keep working
 * whatever the configured mode says. Modes only govern automatic behaviour.
 */
export function decideSegment(type: string, modes: SegmentModes, options: { forced?: boolean | undefined } = {}): SegmentAction {
	const segmentType = assertSegmentType(type);
	const mode = modes[segmentType];
	if (options.forced || mode === "auto") return { mode, autoSkip: true, offer: false };
	if (mode === "ask") return { mode, autoSkip: false, offer: true };

	return { mode, autoSkip: false, offer: false };
}

export function decideSegments(
	markers: ReadonlyArray<{ id: string; type: string }>,
	preferences: LegacySegmentPreferences = {},
): SegmentDecisionPayload {
	const modes = resolveSegmentModes(preferences);

	return {
		modes,
		segments: markers.map((marker) => ({
			markerId: marker.id,
			type: assertSegmentType(marker.type),
			...decideSegment(marker.type, modes),
		})),
	};
}
