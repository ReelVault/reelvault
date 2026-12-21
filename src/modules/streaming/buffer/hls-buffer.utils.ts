import type { TranscodeProgressResponse } from "@reelvault/sdk/common";

import type { HlsBufferAnalysis, HlsBufferedSegment, HlsBufferRange } from "@/modules/streaming/streaming.types";
import { clamp } from "@/utils/math/math.utils";
import { isFiniteNumber } from "@/utils/types/type.utils";

export function parseHlsBuffer(playlist: string, segmentDuration: number): HlsBufferAnalysis {
	return scanHlsBuffer(playlist, segmentDuration, null);
}

/**
 * Parses the playlist and builds the rewritten playlist in the same scan, so a
 * cache miss pays one pass over the text instead of a rewrite pass per regex
 * plus the parse. The rewrite matches the legacy two regex passes byte for
 * byte on the shapes the fused scan reproduces; `rewritten` is `null` for the
 * shapes it does not (unicode line separators, or a quoted `URI="..."` value
 * spanning lines), where the caller applies the legacy rewrite to the raw
 * text instead. The analysis is always populated from the raw text.
 */
export function parseHlsBufferWithRewrite(
	playlist: string,
	segmentDuration: number,
	generation?: number,
): { analysis: HlsBufferAnalysis; rewritten: string | null } {
	const rewrite = createRewriteState(playlist, generation);
	const analysis = scanHlsBuffer(playlist, segmentDuration, rewrite);

	return { analysis, rewritten: finishRewrite(playlist, rewrite) };
}

interface HlsRewriteState {
	generation: number | undefined;
	uriAttributePositions: number[];
	uriAttributeIndex: number;
	carriageReturnPositions: number[];
	carriageReturnIndex: number;
	questionMarkPositions: number[];
	questionMarkIndex: number;
	parts: string[];
	pendingStart: number;
	questionSuffix: string;
	ampersandSuffix: string;
	fallback: boolean;
}

function createRewriteState(playlist: string, generation: number | undefined): HlsRewriteState {
	let questionSuffix = "";
	let ampersandSuffix = "";
	if (generation !== undefined) {
		questionSuffix = `?g=${generation}`;
		ampersandSuffix = `&g=${generation}`;
	}

	const generationDefined = generation !== undefined;

	return {
		generation,
		uriAttributePositions: collectPositions(playlist, 'URI="'),
		uriAttributeIndex: 0,
		carriageReturnPositions: generationDefined ? collectPositions(playlist, "\r") : [],
		carriageReturnIndex: 0,
		questionMarkPositions: generationDefined ? collectPositions(playlist, "?") : [],
		questionMarkIndex: 0,
		parts: [],
		pendingStart: 0,
		questionSuffix,
		ampersandSuffix,
		// The legacy second pass anchors after unicode line separators too, so a
		// text containing one is left to the legacy rewrite.
		fallback: generationDefined && (playlist.includes("\u2028") || playlist.includes("\u2029")),
	};
}

function collectPositions(playlist: string, needle: string): number[] {
	const positions: number[] = [];
	let from = 0;
	for (;;) {
		const index = playlist.indexOf(needle, from);
		if (index === -1) return positions;
		positions.push(index);
		from = index + 1;
	}
}

function finishRewrite(playlist: string, rewrite: HlsRewriteState): string | null {
	if (rewrite.fallback) return null;
	if (rewrite.parts.length === 0) return playlist;
	rewrite.parts.push(playlist.slice(rewrite.pendingStart));

	return rewrite.parts.join("");
}

function scanHlsBuffer(playlist: string, segmentDuration: number, rewrite: HlsRewriteState | null): HlsBufferAnalysis {
	const segments: HlsBufferedSegment[] = [];
	let pendingDuration: number | null = null;
	let complete = false;
	let inOrder = true;

	let position = 0;
	while (position < playlist.length) {
		const newlineIndex = playlist.indexOf("\n", position);
		const rawLineEnd = newlineIndex === -1 ? playlist.length : newlineIndex;
		const lineStart = trimmedLineStart(playlist, position, rawLineEnd);
		const lineEnd = trimmedLineEnd(playlist, lineStart, rawLineEnd);
		const sliceStart = position;
		position = Math.min(rawLineEnd + 1, playlist.length);

		emitRewrittenLine(playlist, rewrite, sliceStart, rawLineEnd);

		if (lineStart >= lineEnd) continue;

		if (playlist.charCodeAt(lineStart) === 35) {
			const extinfDuration = parseExtinfDuration(playlist, lineStart, lineEnd);
			if (extinfDuration !== undefined) {
				pendingDuration = extinfDuration;
			} else if (isEndlistLine(playlist, lineStart, lineEnd)) {
				complete = true;
			}
			continue;
		}

		if (pendingDuration === null) continue;

		const segmentIndex = segmentIndexInLine(playlist, lineStart, lineEnd);
		const duration = pendingDuration;
		pendingDuration = null;
		if (segmentIndex !== null && !recordSegment(segments, segmentIndex, duration, segmentDuration)) inOrder = false;
	}

	if (!inOrder) sortAndDedupeSegments(segments);
	const { ranges, bufferedSeconds, bufferedUntil } = buildBufferRanges(segments);

	return {
		complete,
		segments,
		ranges,
		bufferedSeconds,
		bufferedUntil,
	};
}

// Emits one raw line (its `\n` terminator stays in the pending span) into the
// rewritten parts, applying the legacy passes in order: quoted `URI="..."`
// values first, then the generation suffix on each rewritten line that does
// not start with `#` or whitespace. Unchanged spans accumulate in
// `pendingStart` so a typical segment line costs one slice plus the suffix.
function emitRewrittenLine(playlist: string, rewrite: HlsRewriteState | null, lineStart: number, lineEnd: number): void {
	if (rewrite === null || rewrite.fallback) return;

	while (rewrite.uriAttributeIndex < rewrite.uriAttributePositions.length) {
		const uriPosition = rewrite.uriAttributePositions[rewrite.uriAttributeIndex];
		if (uriPosition === undefined || uriPosition >= lineStart) break;
		rewrite.uriAttributeIndex++;
	}

	const uriPosition = rewrite.uriAttributePositions[rewrite.uriAttributeIndex];
	if (uriPosition !== undefined && uriPosition < lineEnd) {
		emitUriAttributeLine(playlist, rewrite, lineStart, lineEnd);
		return;
	}

	if (rewrite.generation === undefined) return;
	emitGenerationSuffixes(playlist, rewrite, lineStart, lineEnd);
}

function emitUriAttributeLine(playlist: string, rewrite: HlsRewriteState, lineStart: number, lineEnd: number): void {
	const rewrittenLine = rewriteUriAttributesInLine(playlist.slice(lineStart, lineEnd), rewrite);
	if (rewrittenLine === null) {
		rewrite.fallback = true;
		return;
	}

	const line = rewrite.generation === undefined ? rewrittenLine : applyGenerationSuffixes(rewrittenLine, rewrite);
	if (lineStart > rewrite.pendingStart) rewrite.parts.push(playlist.slice(rewrite.pendingStart, lineStart));
	rewrite.parts.push(line);
	rewrite.pendingStart = lineEnd;
}

// The legacy first pass on one line. `null` means a `URI="` value has no
// closing quote on this line, so its match (if any) spans lines and the
// caller falls back to the legacy rewrite over the whole text.
function rewriteUriAttributesInLine(text: string, rewrite: HlsRewriteState): string | null {
	const parts: string[] = [];
	let searchFrom = 0;
	let lastEmit = 0;
	for (;;) {
		const open = text.indexOf('URI="', searchFrom);
		if (open === -1) break;
		const contentStart = open + 5;
		const closing = text.indexOf('"', contentStart);
		if (closing === -1) return null;
		if (closing === contentStart) {
			searchFrom = open + 1;
			continue;
		}

		const uri = text.slice(contentStart, closing);
		const segmentUri = uri === "init.mp4" ? "segments/init.mp4" : uri;
		const replacedUri = withGenerationSuffix(segmentUri, rewrite);
		if (replacedUri !== uri) {
			parts.push(text.slice(lastEmit, open), `URI="${replacedUri}"`);
			lastEmit = closing + 1;
		}
		searchFrom = closing + 1;
	}

	if (parts.length === 0) return text;
	parts.push(text.slice(lastEmit));

	return parts.join("");
}

function withGenerationSuffix(uri: string, rewrite: HlsRewriteState): string {
	if (rewrite.generation === undefined) return uri;

	return `${uri}${uri.includes("?") ? rewrite.ampersandSuffix : rewrite.questionSuffix}`;
}

// The legacy second pass on one already-rewritten line: a `\r` inside the line
// starts a new candidate line, exactly as the multiline `^` anchor did.
function applyGenerationSuffixes(text: string, rewrite: HlsRewriteState): string {
	const parts: string[] = [];
	let candidate = 0;
	let lastEmit = 0;
	while (candidate < text.length) {
		const carriageReturn = text.indexOf("\r", candidate);
		const extentEnd = carriageReturn === -1 ? text.length : carriageReturn;
		if (isGenerationTarget(text, candidate, extentEnd)) {
			const subLine = text.slice(candidate, extentEnd);
			parts.push(text.slice(lastEmit, extentEnd), subLine.includes("?") ? rewrite.ampersandSuffix : rewrite.questionSuffix);
			lastEmit = extentEnd;
		}
		candidate = extentEnd === text.length ? text.length : extentEnd + 1;
	}

	if (parts.length === 0) return text;
	parts.push(text.slice(lastEmit));

	return parts.join("");
}

// The legacy second pass over a raw line that contains no `URI="`, tracked in
// raw coordinates so the pending span stays one slice up to each insertion.
function emitGenerationSuffixes(playlist: string, rewrite: HlsRewriteState, lineStart: number, lineEnd: number): void {
	let candidate = lineStart;
	while (candidate < lineEnd) {
		while (rewrite.carriageReturnIndex < rewrite.carriageReturnPositions.length) {
			const carriageReturn = rewrite.carriageReturnPositions[rewrite.carriageReturnIndex];
			if (carriageReturn === undefined || carriageReturn >= candidate) break;
			rewrite.carriageReturnIndex++;
		}

		const carriageReturn = rewrite.carriageReturnPositions[rewrite.carriageReturnIndex];
		const extentEnd = carriageReturn !== undefined && carriageReturn < lineEnd ? carriageReturn : lineEnd;
		if (isGenerationTarget(playlist, candidate, extentEnd)) {
			rewrite.parts.push(playlist.slice(rewrite.pendingStart, extentEnd), generationSuffixFor(rewrite, candidate, extentEnd));
			rewrite.pendingStart = extentEnd;
		}
		candidate = extentEnd === lineEnd ? lineEnd : extentEnd + 1;
	}
}

function generationSuffixFor(rewrite: HlsRewriteState, start: number, end: number): string {
	while (rewrite.questionMarkIndex < rewrite.questionMarkPositions.length) {
		const questionMark = rewrite.questionMarkPositions[rewrite.questionMarkIndex];
		if (questionMark === undefined || questionMark >= start) break;
		rewrite.questionMarkIndex++;
	}

	const questionMark = rewrite.questionMarkPositions[rewrite.questionMarkIndex];

	return questionMark !== undefined && questionMark < end ? rewrite.ampersandSuffix : rewrite.questionSuffix;
}

function isGenerationTarget(text: string, start: number, end: number): boolean {
	if (start >= end) return false;
	const code = text.charCodeAt(start);

	return code !== 35 && !isTrimSpace(code);
}

export function isPositionBuffered(analysis: HlsBufferAnalysis, position: number): boolean {
	return analysis.ranges.some((range) => position >= range.startTime && position < range.endTime);
}

export function getBufferedSeekStart(analysis: HlsBufferAnalysis, position: number, segmentDuration: number): number | null {
	return isPositionBuffered(analysis, position) ? Math.floor(Math.max(0, position) / segmentDuration) * segmentDuration : null;
}

export function calculateBufferProgress(bufferedUntil: number, duration: number | null): number | null {
	if (!duration || duration <= 0) return null;

	return clamp(Number(((bufferedUntil / duration) * 100).toFixed(2)), 0, 100);
}

export type BufferState = "completed" | "transcoding" | "pending";

export interface BufferProgress {
	state: BufferState;
	active: boolean;
	transcodedSeconds: number;
	transcodedUntil: number;
	remainingSeconds: number | null;
	progressPercent: number | null;
}

function resolveBufferState(complete: boolean, active: boolean): BufferState {
	if (complete) return "completed";

	return active ? "transcoding" : "pending";
}

function round2(value: number): number {
	return Number(value.toFixed(2));
}

/** Shared state + progress projection for the diagnostics and transcode-progress responses. */
export function toBufferProgress(analysis: HlsBufferAnalysis, active: boolean, duration: number | null): BufferProgress {
	const transcodedUntil = round2(analysis.bufferedUntil);

	return {
		state: resolveBufferState(analysis.complete, active),
		active,
		transcodedSeconds: round2(analysis.bufferedSeconds),
		transcodedUntil,
		remainingSeconds: duration === null ? null : Math.max(0, round2(duration - transcodedUntil)),
		progressPercent: calculateBufferProgress(transcodedUntil, duration),
	};
}

/** The transcode-progress response body, shared by the REST read and the realtime frame so both carry identical payloads. */
export function buildTranscodeProgressResponse(input: {
	sessionId: string;
	mediaFileId: string;
	analysis: HlsBufferAnalysis;
	active: boolean;
	duration: number | null;
	segmentDurationSeconds: number;
}): TranscodeProgressResponse {
	const progress = toBufferProgress(input.analysis, input.active, input.duration);

	return {
		sessionId: input.sessionId,
		mediaFileId: input.mediaFileId,
		state: progress.state,
		active: progress.active,
		segmentDuration: input.segmentDurationSeconds,
		segments: input.analysis.segments.length,
		transcodedSeconds: progress.transcodedSeconds,
		transcodedUntil: progress.transcodedUntil,
		duration: input.duration,
		remainingSeconds: progress.remainingSeconds,
		progressPercent: progress.progressPercent,
		ranges: input.analysis.ranges,
	};
}

// The ECMAScript trim set, as char codes: the index scan trims line edges
// without slicing a trimmed copy of every line.
function isTrimSpace(code: number): boolean {
	if (code >= 8192 && code <= 8202) return true;

	switch (code) {
		case 9:
		case 10:
		case 11:
		case 12:
		case 13:
		case 32:
		case 160:
		case 5760:
		case 65279:
		case 8232:
		case 8233:
		case 8239:
		case 8287:
		case 12288:
			return true;
		default:
			return false;
	}
}

function trimmedLineStart(playlist: string, start: number, end: number): number {
	let lineStart = start;
	while (lineStart < end && isTrimSpace(playlist.charCodeAt(lineStart))) lineStart++;

	return lineStart;
}

function trimmedLineEnd(playlist: string, start: number, end: number): number {
	let lineEnd = end;
	while (lineEnd > start && isTrimSpace(playlist.charCodeAt(lineEnd - 1))) lineEnd--;

	return lineEnd;
}

function isEndlistLine(playlist: string, start: number, end: number): boolean {
	return end - start === 14 && playlist.startsWith("#EXT-X-ENDLIST", start);
}

// The caller has verified the leading `#`. `undefined` means the line is not
// an `#EXTINF:<digits/dots>` line at all (a pending duration survives it, as
// a failed regex match did); `null` means it matched but the number is not
// finite (the pending duration clears).
function parseExtinfDuration(playlist: string, start: number, end: number): number | null | undefined {
	if (
		end - start < 9 ||
		playlist.charCodeAt(start + 1) !== 69 ||
		playlist.charCodeAt(start + 2) !== 88 ||
		playlist.charCodeAt(start + 3) !== 84 ||
		playlist.charCodeAt(start + 4) !== 73 ||
		playlist.charCodeAt(start + 5) !== 78 ||
		playlist.charCodeAt(start + 6) !== 70 ||
		playlist.charCodeAt(start + 7) !== 58
	) {
		return undefined;
	}

	let runEnd = start + 8;
	while (runEnd < end) {
		const code = playlist.charCodeAt(runEnd);
		if ((code < 48 || code > 57) && code !== 46) break;
		runEnd++;
	}
	if (runEnd === start + 8) return undefined;

	const duration = Number(playlist.slice(start + 8, runEnd));

	return isFiniteNumber(duration) ? duration : null;
}

// The `(?:^|/)seg_(\d+)\.m4s(?:\?.*)?$` the old parser delegated to, scanned
// in place: the first `seg_<digits>.m4s` at the line start or after a `/`
// whose following `?query` (if any) reaches the trimmed line end.
function segmentIndexInLine(playlist: string, start: number, end: number): number | null {
	for (let index = start; index < end; index++) {
		if (playlist.charCodeAt(index) !== 115) continue;
		if (index !== start && playlist.charCodeAt(index - 1) !== 47) continue;
		if (
			index + 4 > end ||
			playlist.charCodeAt(index + 1) !== 101 ||
			playlist.charCodeAt(index + 2) !== 103 ||
			playlist.charCodeAt(index + 3) !== 95
		) {
			continue;
		}

		const digitEnd = scanDigitRun(playlist, index + 4, end);
		if (digitEnd === index + 4) continue;
		if (!hasSegmentSuffix(playlist, digitEnd, end)) continue;

		return Number(playlist.slice(index + 4, digitEnd));
	}

	return null;
}

function scanDigitRun(playlist: string, start: number, end: number): number {
	let index = start;
	while (index < end) {
		const code = playlist.charCodeAt(index);
		if (code < 48 || code > 57) break;
		index++;
	}

	return index;
}

function hasSegmentSuffix(playlist: string, digitEnd: number, end: number): boolean {
	const suffixEnd = digitEnd + 4;
	if (suffixEnd > end) return false;
	if (
		playlist.charCodeAt(digitEnd) !== 46 ||
		playlist.charCodeAt(digitEnd + 1) !== 109 ||
		playlist.charCodeAt(digitEnd + 2) !== 52 ||
		playlist.charCodeAt(digitEnd + 3) !== 115
	) {
		return false;
	}
	if (suffixEnd === end) return true;

	return playlist.charCodeAt(suffixEnd) === 63 && !hasLineTerminator(playlist, suffixEnd + 1, end);
}

// The old regex `.*` query tail could not cross a line terminator; `\n`
// itself never occurs inside a line here, so only these three can appear.
function hasLineTerminator(playlist: string, start: number, end: number): boolean {
	for (let index = start; index < end; index++) {
		const code = playlist.charCodeAt(index);
		if (code === 13 || code === 8232 || code === 8233) return true;
	}

	return false;
}

function recordSegment(segments: HlsBufferedSegment[], segmentIndex: number, duration: number, segmentDuration: number): boolean {
	const startTime = segmentIndex * segmentDuration;

	return insertSegment(segments, {
		index: segmentIndex,
		startTime,
		endTime: startTime + duration,
		duration,
	});
}

// Appends in playlist order. Playlists arrive ascending, so the common case
// is a push (or an adjacent-duplicate replacement: last one wins, as the
// old Map did); only a descending index leaves the array unsorted, which
// the caller then sorts and dedupes. Returns whether order was kept.
function insertSegment(segments: HlsBufferedSegment[], segment: HlsBufferedSegment): boolean {
	const lastSegment = segments.at(-1);
	if (lastSegment === undefined || segment.index > lastSegment.index) {
		segments.push(segment);
		return true;
	}
	if (segment.index === lastSegment.index) {
		segments.pop();
		segments.push(segment);
		return true;
	}

	segments.push(segment);

	return false;
}

// The sort is stable, so among equal indices the last-encountered segment
// stays last and is the one kept — the old Map's last-wins duplicate.
function sortAndDedupeSegments(segments: HlsBufferedSegment[]): void {
	segments.sort((left, right) => left.index - right.index);
	let writeIndex = 0;
	for (let readIndex = 0; readIndex < segments.length; readIndex++) {
		const segment = segments[readIndex];
		if (segment === undefined) continue;
		if (segments[readIndex + 1]?.index === segment.index) continue;
		segments[writeIndex] = segment;
		writeIndex++;
	}
	segments.length = writeIndex;
}

function buildBufferRanges(segments: readonly HlsBufferedSegment[]): {
	ranges: HlsBufferRange[];
	bufferedSeconds: number;
	bufferedUntil: number;
} {
	const ranges: HlsBufferRange[] = [];
	let bufferedSeconds = 0;
	let bufferedUntil = 0;

	for (const segment of segments) {
		bufferedSeconds += segment.duration;
		bufferedUntil = segment.endTime;
		const lastRange = ranges.at(-1);
		if (lastRange !== undefined && segment.index === lastRange.endSegment + 1) {
			lastRange.endSegment = segment.index;
			lastRange.endTime = segment.endTime;
			lastRange.segmentCount++;
			continue;
		}

		ranges.push({
			startTime: segment.startTime,
			endTime: segment.endTime,
			startSegment: segment.index,
			endSegment: segment.index,
			segmentCount: 1,
		});
	}

	return { ranges, bufferedSeconds, bufferedUntil };
}
