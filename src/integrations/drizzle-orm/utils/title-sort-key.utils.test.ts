import { describe, expect, test } from "bun:test";

import { sql } from "drizzle-orm";

import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { foldReplaceChain, titleSortKey, titleSortKeySql } from "./title-sort-key.utils";

const SAMPLES = [
	["Łowca androidów", "lowca androidow"],
	["Śnieg", "snieg"],
	["Żniwa", "zniwa"],
	["ŻÓŁĆ", "zolc"],
	["Éclair", "eclair"],
	["Ärger im Paradies", "arger im paradies"],
	["Straße", "strasse"],
	["Æon Flux", "aeon flux"],
	["Œuvre", "oeuvre"],
	["Ñandú", "nandu"],
	["Øresund", "oresund"],
	["Škola", "skola"],
	["Мария", "Мария"],
	["東京物語", "東京物語"],
	["The Matrix", "the matrix"],
	["12 Angry Men", "12 angry men"],
	["THE MATRIX RELOADED", "the matrix reloaded"],
	["AbC xYz", "abc xyz"],
	["ÆON ŒUVRE", "aeon oeuvre"],
	["ẞtraße", "ẞtrasse"],
	["😀 Movie Night", "😀 movie night"],
	["𝄞 Music", "𝄞 music"],
	["🎬", "🎬"],
	["Cafe\u0301 Society", "cafe\u0301 society"],
	["E\u0301clair", "e\u0301clair"],
	["A\u030a", "a\u030a"],
	["ΩΜΕΓΑ", "ΩΜΕΓΑ"],
	["ſecret", "ſecret"],
	["ﬁle", "ﬁle"],
	["", ""],
] as const;

const db = useTestDatabase();

describe("title sort key", () => {
	test("folds accents and case so each title sorts under its base letter", () => {
		expect(titleSortKey("Łowca")).toBe("lowca");
		expect(titleSortKey("Żniwa")).toBe("zniwa");
		expect(titleSortKey("Straße")).toBe("strasse");
		expect(titleSortKey("Æon")).toBe("aeon");
	});

	test("orders Polish titles the way a reader expects", () => {
		const sorted = ["Zwierzogród", "Żniwa", "Śnieg", "Łowca androidów", "Lalka", "Sen"].toSorted((a, b) =>
			titleSortKey(a) < titleSortKey(b) ? -1 : 1,
		);

		expect(sorted).toEqual(["Lalka", "Łowca androidów", "Sen", "Śnieg", "Żniwa", "Zwierzogród"]);
	});

	test("escapes a quote in a fold pair instead of ending the SQL literal", async () => {
		const expression = sql.raw(`LOWER(REPLACE('a''b'${foldReplaceChain([["'", "x"]])})`);
		const [row] = await db
			.client()
			.select({ key: expression })
			.from(sql`(SELECT 1)`);

		expect(row?.key).toBe("axb");
	});

	test("the SQL key and the JavaScript key both give the expected key", async () => {
		for (const [title, expected] of SAMPLES) {
			const [row] = await db
				.client()
				.select({ key: titleSortKeySql(sql`${title}`) })
				.from(sql`(SELECT 1)`);
			expect({ title, sql: row?.key, js: titleSortKey(title) }).toEqual({ title, sql: expected, js: expected });
		}
	});
});
