import type { HlsBufferAnalysis, HlsBufferedSegment, HlsBufferRange } from "@/modules/streaming/streaming.types";
import { clamp } from "@/utils/math/math.utils";
import { isFiniteNumber } from "@/utils/types/type.utils";

export function parseHlsBuffer(playlist: string, segmentDuration: number): HlsBufferAnalysis {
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
		position = Math.min(rawLineEnd + 1, playlist.length);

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
