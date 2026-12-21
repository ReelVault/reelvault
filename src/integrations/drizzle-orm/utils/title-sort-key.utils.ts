import { type SQL, sql, type SQLWrapper } from "drizzle-orm";

/**
 * Letters that sort under their base letter, in the order a reader expects ("Łowca" among
 * the L titles, "Éclair" among the E titles). SQLite's LOWER, UPPER and NOCASE fold only
 * ASCII, so every accented form is listed in both cases and replaced by an ASCII string.
 * Browse by letter reads the stored key of this fold.
 */
const FOLD_GROUPS: ReadonlyArray<readonly [string, string]> = [
	["a", "ąäáàâãåāăÄĄÁÀÂÃÅĀĂ"],
	["c", "ćčçĆČÇ"],
	["d", "ďđĎĐ"],
	["e", "ęéèêëěēėĘÉÈÊËĚĒĖ"],
	["g", "ğĞ"],
	["i", "íìîïīįÍÌÎÏĪĮ"],
	["l", "łĺľĻŁĹĽ"],
	["n", "ńñňŃÑŇ"],
	["o", "óòôöõøőōÓÒÔÖÕØŐŌ"],
	["r", "řŕŘŔ"],
	["s", "śšşșŚŠŞȘ"],
	["t", "ťţțŤŢȚ"],
	["u", "úùûüůűūųÚÙÛÜŮŰŪŲ"],
	["y", "ýÿÝŸ"],
	["z", "źżžŹŻŽ"],
];

const FOLD_MULTI: ReadonlyArray<readonly [string, string]> = [
	["ß", "ss"],
	["æ", "ae"],
	["Æ", "ae"],
	["œ", "oe"],
	["Œ", "oe"],
];

const FOLD_PAIRS: ReadonlyArray<readonly [string, string]> = [
	...FOLD_GROUPS.flatMap(([base, forms]) => forms.split("").map((form) => [form, base] as const)),
	...FOLD_MULTI,
];

let maxFoldCode = 0;
for (const [from] of FOLD_PAIRS) {
	const code = from.charCodeAt(0);
	if (code > maxFoldCode) maxFoldCode = code;
}

// Indexed by code unit: every fold source is one code unit, so a flat table
// replaces a per-character Map lookup. Codes past the table — including astral
// surrogate halves, which reassemble unchanged — pass through.
const FOLD_TABLE = Array.from<string | undefined>({ length: maxFoldCode + 1 });
for (const [from, to] of FOLD_PAIRS) FOLD_TABLE[from.charCodeAt(0)] = to;

/** A SQL string literal: a single quote is escaped by doubling it. */
function sqlStringLiteral(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

/**
 * The `REPLACE(...)` tail of the fold chain for the given pairs, closing one
 * call per pair. Exported so a test can feed a pair containing a quote through
 * the same escaping the real table uses.
 */
export function foldReplaceChain(pairs: ReadonlyArray<readonly [string, string]>): string {
	return pairs
		.toReversed()
		.map(([from, to]) => `, ${sqlStringLiteral(from)}, ${sqlStringLiteral(to)})`)
		.join("");
}

// Literals, not bound parameters: SQLite rejects a parameter inside an index expression, and an
// ORDER BY term only uses an expression index when it is the same expression.
const FOLD_PREFIX = `LOWER(${"REPLACE(".repeat(FOLD_PAIRS.length)}`;
const FOLD_SUFFIX = `${foldReplaceChain(FOLD_PAIRS)})`;

/** The folded, lower-case sort key of a title expression: accents removed, ASCII lower-cased. */
export function titleSortKeySql(expression: SQLWrapper): SQL {
	return sql`${sql.raw(FOLD_PREFIX)}${expression}${sql.raw(FOLD_SUFFIX)}`;
}

/** The same key computed in JavaScript, for keyset cursors. It must agree with `titleSortKeySql`. */
export function titleSortKey(title: string): string {
	let key = "";
	for (let index = 0; index < title.length; index++) {
		const code = title.charCodeAt(index);
		const folded = FOLD_TABLE[code];
		if (folded !== undefined) key += folded;
		else if (code >= 65 && code <= 90) key += String.fromCharCode(code + 32);
		else key += String.fromCharCode(code);
	}

	return key;
}
