import { expect, test } from "bun:test";

import { toCsvLine } from "./csv.utils";

test("neutralizes a text cell a spreadsheet would run as a formula", () => {
	expect(toCsvLine(["=cmd|' /C calc'!A0", "+1", "-1", "@SUM(A1)", "\tTAB"])).toBe(`'=cmd|' /C calc'!A0,'+1,'-1,'@SUM(A1),'\tTAB`);
});

test("keeps a negative number a number", () => {
	expect(toCsvLine([-1, -1.5])).toBe("-1,-1.5");
});

test("quotes a neutralized cell that also holds a separator", () => {
	expect(toCsvLine(["=A1,B2"])).toBe(`"'=A1,B2"`);
});
