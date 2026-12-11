import { type SQL, type SQLWrapper, sql } from "drizzle-orm";

/**
 * Letters that sort under their base letter, in the order a reader expects ("Łowca" among
 * the L titles, "Éclair" among the E titles). SQLite's LOWER, UPPER and NOCASE fold only
 * ASCII, so every accented form is listed in both cases and replaced by an ASCII string.
 * Browse by letter folds the same Polish letters (`ACCENTED_LETTER_FORMS`).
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

const FOLD_MAP = new Map(FOLD_PAIRS);

// Literals, not bound parameters: SQLite rejects a parameter inside an index expression, and an
// ORDER BY term only uses an expression index when it is the same expression.
const FOLD_PREFIX = `LOWER(${"REPLACE(".repeat(FOLD_PAIRS.length)}`;
const FOLD_SUFFIX = `${FOLD_PAIRS.toReversed()
	.map(([from, to]) => `, '${from}', '${to}')`)
	.join("")})`;

/** The key expression as SQL text, for hand-written statements such as the query-plan audit. */
export function titleSortKeyText(expression: string): string {
	return `${FOLD_PREFIX}${expression}${FOLD_SUFFIX}`;
}

/** The folded, lower-case sort key of a title expression: accents removed, ASCII lower-cased. */
export function titleSortKeySql(expression: SQLWrapper): SQL {
	return sql`${sql.raw(FOLD_PREFIX)}${expression}${sql.raw(FOLD_SUFFIX)}`;
}

/** The same key computed in JavaScript, for keyset cursors. It must agree with `titleSortKeySql`. */
export function titleSortKey(title: string): string {
	let key = "";
	for (const char of title) {
		const folded = FOLD_MAP.get(char);
		if (folded !== undefined) key += folded;
		else if (char >= "A" && char <= "Z") key += char.toLowerCase();
		else key += char;
	}

	return key;
}
