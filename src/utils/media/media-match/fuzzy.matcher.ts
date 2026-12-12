import { normalizeForFuzzy } from "./normalize.utils";

// Reusable scratch rows and target codes for the distance matrix —
// synchronous and never re-entered (no callback runs while a comparison is in
// flight), so sharing them across calls needs no per-call allocation.
let scratchCapacity = 64;
let scratchPreviousRow = new Int32Array(scratchCapacity);
let scratchCurrentRow = new Int32Array(scratchCapacity);
let scratchTargetCodes = new Int32Array(scratchCapacity);

function ensureScratchCapacity(needed: number): void {
	if (needed <= scratchCapacity) return;

	let capacity = scratchCapacity;
	while (capacity < needed) capacity <<= 1;

	scratchCapacity = capacity;
	scratchPreviousRow = new Int32Array(capacity);
	scratchCurrentRow = new Int32Array(capacity);
	scratchTargetCodes = new Int32Array(capacity);
}

/**
 * Levenshtein distance with a banded early exit: returns `null` as soon as the
 * distance provably exceeds `maxDistance`, so a scan over many candidates pays
 * (at most) a thin diagonal band of the matrix per row.
 */
export function boundedLevenshtein(source: string, target: string, maxDistance: number): number | null {
	if (source === target) return 0;
	if (!(maxDistance >= 0)) return null;

	// Distances are integers, so a fractional cap floors to the same verdicts.
	const max = Math.floor(maxDistance);

	if (Math.abs(source.length - target.length) > max) return null;

	// Ensure target is the shorter string to minimize row memory and inner loop iterations.
	const s = source.length >= target.length ? source : target;
	const t = source.length >= target.length ? target : source;
	const sLen = s.length;
	const tLen = t.length;

	ensureScratchCapacity(tLen + 1);
	for (let j = 0; j < tLen; j++) scratchTargetCodes[j] = t.charCodeAt(j);

	const initialHigh = Math.min(tLen, max);
	for (let j = 0; j <= initialHigh; j++) scratchPreviousRow[j] = j;

	for (let i = 1; i <= sLen; i++) {
		const rowMinimum = nextDistanceRow(i, tLen, max, s.charCodeAt(i - 1));
		if (rowMinimum > max) return null;

		const temp = scratchPreviousRow;
		scratchPreviousRow = scratchCurrentRow;
		scratchCurrentRow = temp;
	}

	const distance = scratchPreviousRow[tLen] ?? Number.POSITIVE_INFINITY;

	return distance <= max ? distance : null;
}

/**
 * One banded row of the distance matrix; returns the row's smallest distance.
 * Cells outside the band `|i-j| <= max` lie on no within-cap path, so they
 * read as just past the cap (`max + 1`) instead of being computed; the two
 * boundary cells a band edge reads are stamped before the loop.
 */
function nextDistanceRow(i: number, tLen: number, max: number, sCode: number): number {
	const previous = scratchPreviousRow;
	const current = scratchCurrentRow;
	const beyondCap = max + 1;
	const low = Math.max(1, i - max);
	const high = Math.min(tLen, i + max);
	const previousHigh = Math.min(tLen, i - 1 + max);
	if (previousHigh < tLen) previous[previousHigh + 1] = beyondCap;

	current[0] = i;
	if (low > 1) current[low - 1] = beyondCap;

	let rowMinimum = i;
	for (let j = low; j <= high; j++) {
		const cost = sCode === (scratchTargetCodes[j - 1] ?? -1) ? 0 : 1;
		const substitution = (previous[j - 1] ?? beyondCap) + cost;
		const deletion = (previous[j] ?? beyondCap) + 1;
		const insertion = (current[j - 1] ?? beyondCap) + 1;
		let value = substitution;
		if (deletion < value) value = deletion;
		if (insertion < value) value = insertion;

		current[j] = value;
		if (value < rowMinimum) rowMinimum = value;
	}

	return rowMinimum;
}

/** The folded query token and its distance budget, prepared once per search. */
export interface PreparedFuzzyQuery {
	readonly query: string;
	readonly maxDistance: number;
}

export function prepareFuzzyQuery(queryToken: string, maxDistance: number): PreparedFuzzyQuery {
	return { query: normalizeForFuzzy(queryToken), maxDistance };
}

// Reusable token ranges over the normalized title — synchronous and never
// re-entered (the distance kernel below runs no callbacks), so sharing one
// buffer across calls needs no per-call allocation. Two slots per token.
let tokenRanges = new Int32Array(64);

function growTokenRanges(needed: number): void {
	let capacity = tokenRanges.length;
	while (capacity < needed) capacity <<= 1;

	tokenRanges = new Int32Array(capacity);
}

/** Whether the code unit is one the `\s` in `normalize.utils` splits on (all of them are single code units). */
function isWhitespaceCode(code: number): boolean {
	if (code === 32 || (code >= 9 && code <= 13)) return true;
	if (code < 160) return false;

	return (
		code === 160 ||
		code === 5760 ||
		(code >= 8192 && code <= 8202) ||
		code === 8232 ||
		code === 8233 ||
		code === 8239 ||
		code === 8287 ||
		code === 12288 ||
		code === 65279
	);
}

/** Records every token of `normalized` as `[start, end)` slots and returns the token count. */
function recordTokenRanges(normalized: string): number {
	let tokenCount = 0;
	let index = 0;
	const length = normalized.length;
	while (index < length) {
		while (index < length && isWhitespaceCode(normalized.charCodeAt(index))) index++;
		if (index >= length) break;

		const start = index;
		while (index < length && !isWhitespaceCode(normalized.charCodeAt(index))) index++;

		if (tokenCount * 2 + 2 > tokenRanges.length) growTokenRanges(tokenCount * 2 + 2);
		tokenRanges[tokenCount * 2] = start;
		tokenRanges[tokenCount * 2 + 1] = index;
		tokenCount++;
	}

	return tokenCount;
}

/** Whether `length` code units of `text` at `textIndex` equal those of `other` at `otherIndex`. */
function matchesAt(text: string, textIndex: number, other: string, otherIndex: number, length: number): boolean {
	for (let index = 0; index < length; index++) {
		if (text.charCodeAt(textIndex + index) !== other.charCodeAt(otherIndex + index)) return false;
	}

	return true;
}

/** Whether the token range equals the query, code unit by code unit. */
function tokenEqualsQuery(normalized: string, start: number, end: number, query: string): boolean {
	return end - start === query.length && matchesAt(normalized, start, query, 0, query.length);
}

/** Whether the query occurs inside the token range (the token `includes` the query). */
function tokenContainsQuery(normalized: string, start: number, end: number, query: string): boolean {
	if (query.length === 0) return true;
	const lastStart = end - query.length;
	for (let position = start; position <= lastStart; position++) {
		if (matchesAt(normalized, position, query, 0, query.length)) return true;
	}

	return false;
}

/** Whether the token range occurs inside the query (the query `includes` the token). */
function queryContainsToken(query: string, normalized: string, start: number, end: number): boolean {
	const tokenLength = end - start;
	const lastStart = query.length - tokenLength;
	for (let position = 0; position <= lastStart; position++) {
		if (matchesAt(query, position, normalized, start, tokenLength)) return true;
	}

	return false;
}

/**
 * `boundedLevenshtein` between the query and a token range of the normalized
 * title, with the same longer-source/shorter-target orientation and banded
 * kernel — so the verdict is the one the string version would give the token.
 */
function boundedLevenshteinRange(query: string, normalized: string, start: number, end: number, maxDistance: number): number | null {
	if (!(maxDistance >= 0)) return null;

	const max = Math.floor(maxDistance);
	const tokenLength = end - start;
	if (Math.abs(query.length - tokenLength) > max) return null;

	const tokenIsLonger = tokenLength > query.length;
	const sourceText = tokenIsLonger ? normalized : query;
	const sourceStart = tokenIsLonger ? start : 0;
	const targetText = tokenIsLonger ? query : normalized;
	const targetStart = tokenIsLonger ? 0 : start;
	const sLen = tokenIsLonger ? tokenLength : query.length;
	const tLen = tokenIsLonger ? query.length : tokenLength;

	ensureScratchCapacity(tLen + 1);
	for (let j = 0; j < tLen; j++) scratchTargetCodes[j] = targetText.charCodeAt(targetStart + j);

	const initialHigh = Math.min(tLen, max);
	for (let j = 0; j <= initialHigh; j++) scratchPreviousRow[j] = j;

	for (let i = 1; i <= sLen; i++) {
		const rowMinimum = nextDistanceRow(i, tLen, max, sourceText.charCodeAt(sourceStart + i - 1));
		if (rowMinimum > max) return null;

		const temp = scratchPreviousRow;
		scratchPreviousRow = scratchCurrentRow;
		scratchCurrentRow = temp;
	}

	const distance = scratchPreviousRow[tLen] ?? Number.POSITIVE_INFINITY;

	return distance <= max ? distance : null;
}

/**
 * Best distance between the (single) prepared query token and any word of the title.
 * `null` means the title cannot match within the accepted distance.
 */
export function fuzzyTitleDistancePrepared({ query, maxDistance }: PreparedFuzzyQuery, title: string): number | null {
	if (!query) return null;

	const normalized = normalizeForFuzzy(title);
	const tokenCount = recordTokenRanges(normalized);
	let best: number | null = null;
	for (let token = 0; token < tokenCount; token++) {
		const start = tokenRanges[token * 2] ?? 0;
		const end = tokenRanges[token * 2 + 1] ?? start;
		if (tokenEqualsQuery(normalized, start, end, query)) return 0;

		// Contained words (prefix-stemmed queries, "war" in "Warsaw") are near
		// hits priced by the length gap — but only while within the threshold.
		if (tokenContainsQuery(normalized, start, end, query) || queryContainsToken(query, normalized, start, end)) {
			const gap = Math.abs(end - start - query.length);
			if (gap <= maxDistance && (best === null || gap < best)) best = gap;

			continue;
		}

		const distance = boundedLevenshteinRange(query, normalized, start, end, maxDistance);
		if (distance !== null && (best === null || distance < best)) best = distance;
	}

	return best;
}

export function fuzzyTitleDistance(queryToken: string, title: string, maxDistance: number): number | null {
	return fuzzyTitleDistancePrepared(prepareFuzzyQuery(queryToken, maxDistance), title);
}
