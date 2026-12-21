import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import { MemoryCache } from "@/utils/cache/memory.cache";

import { normalizeForFuzzy } from "./normalize.utils";

const NON_WORD_SEQUENCE = /[^\p{L}\p{N}]+/gu;

/** Entries scale with installed RAM: 5,000 at 1 GiB, 10,000 from 2 GiB, 4,000 when RAM is unknown. */
export function normalizeSearchTextCacheMaxSize(resources: Pick<SystemResourcesService, "getRamScaled">): number {
	return resources.getRamScaled(5_000, 4_000, 10_000);
}

// Pure function, so a cached result is always the right result. Search ranks
// the same titles across keystrokes and searches; without this the regex
// collapse and trim below repeat per candidate even when the fold is cached.
const normalizeSearchCache = new MemoryCache<string>({
	ttlMs: -1,
	maxSize: normalizeSearchTextCacheMaxSize(systemResourcesService),
	name: "normalize-search",
});

function capitalize(word: string): string {
	return word.charAt(0).toUpperCase() + word.slice(1);
}

/** Folds a search text to space-separated words, matching how FTS5 tokenizes titles. */
export function normalizeSearchText(value: string): string {
	const cached = normalizeSearchCache.get(value);
	if (cached !== null) return cached;

	const normalized = normalizeForFuzzy(value).replaceAll(NON_WORD_SEQUENCE, " ").trim();
	normalizeSearchCache.set(value, normalized);

	return normalized;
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
	if (!needle) return 5;

	const haystack = normalizeSearchText(title);
	if (haystack === needle) return 0;

	let best = 5;
	let from = 0;
	for (let index = haystack.indexOf(needle, from); index !== -1; index = haystack.indexOf(needle, from)) {
		let tier: number;
		if (index === 0) {
			tier = haystack.charCodeAt(needle.length) === 32 ? 1 : 2;
		} else {
			tier = haystack.charCodeAt(index - 1) === 32 ? 3 : 4;
		}

		if (tier < best) best = tier;
		// Later occurrences are tier 3 at best, so 1-3 cannot improve.
		if (best <= 3) return best;
		from = index + 1;
	}

	return best;
}
