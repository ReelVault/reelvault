import { trimAndFilter } from "@/utils/array/array.utils";

const WHITESPACE_RE = /\s+/;

/**
 * FTS5 MATCH query from user input: every whitespace token becomes a
 * double-quoted prefix term (`"sta" "trek"*`) — implicit AND, prefix on each
 * token. Quoting defuses FTS5 syntax characters in the input. Empty string
 * means the term produced no usable token.
 *
 * Shared by the global search and the catalog `q` filter so both rank the
 * same tokenization of a title.
 */
export function ftsMatchQuery(term: string): string {
	const tokens = trimAndFilter(term.split(WHITESPACE_RE)).map((token) => `"${token.replaceAll('"', '""')}"*`);

	return tokens.join(" ");
}

/**
 * Quoted phrase for the trigram index: the tokenizer sees every character
 * triple, so the phrase matches the term as one literal substring (never a
 * token prefix). Quotes inside the term are doubled, FTS5-style.
 */
export function trigramPhraseQuery(term: string): string {
	return `"${term.replaceAll('"', '""')}"`;
}
