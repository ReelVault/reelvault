import { normalizeForFuzzy } from "./normalize.utils";

const NON_WORD_SEQUENCE = /[^\p{L}\p{N}]+/gu;

function capitalize(word: string): string {
	return word.charAt(0).toUpperCase() + word.slice(1);
}

/** Folds a search text to space-separated words, matching how FTS5 tokenizes titles. */
export function normalizeSearchText(value: string): string {
	return normalizeForFuzzy(value).replaceAll(NON_WORD_SEQUENCE, " ").trim();
}

/** GLOB patterns that find titles starting with the search term, in its likely capitalizations. */
export function titlePrefixPatterns(term: string): string[] {
	const normalized = normalizeSearchText(term);
	if (!normalized) return [];

	const words = normalized.split(" ");
	const variants = new Set<string>([
		normalized,
		capitalize(normalized),
		words.map((word) => capitalize(word)).join(" "),
		normalized.toUpperCase(),
	]);

	return [...variants].map((variant) => `${variant}*`);
}

/** The term normalized once, so a candidate loop does not repeat the same fold. */
export function prepareSearchNeedle(term: string): string {
	return normalizeSearchText(term);
}

/**
 * How closely a title matches a search term, as a tier where lower is better:
 * exact, whole query at the start, query inside the first word, query starting
 * a later word, query inside a later word, or no literal occurrence at all.
 * The needle is prepared once per search, not once per candidate.
 */
export function titleSearchRelevancePrepared(needle: string, title: string): number {
	const haystack = normalizeSearchText(title);
	if (!needle) return 5;
	if (haystack === needle) return 0;

	let best = 5;
	let from = 0;
	for (let index = haystack.indexOf(needle, from); index !== -1; index = haystack.indexOf(needle, from)) {
		let tier: number;
		if (index === 0) {
			tier = haystack.startsWith(`${needle} `) ? 1 : 2;
		} else {
			tier = haystack.at(index - 1) === " " ? 3 : 4;
		}

		if (tier < best) best = tier;
		if (best === 1) return 1;
		from = index + 1;
	}

	return best;
}

export function titleSearchRelevance(term: string, title: string): number {
	return titleSearchRelevancePrepared(prepareSearchNeedle(term), title);
}
