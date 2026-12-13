import { expect, test } from "bun:test";
import { moved, type RequestParts } from "./api-1-6.utils";

interface MovedPathCase {
	title: string;
	template: string;
	params: Record<string, string>;
	expected: string;
}

/** Expected paths are the literal results the regex replacement produced before the pre-split. */
const CASES: MovedPathCase[] = [
	{
		title: "a moved route with no parameters keeps its target path reading",
		template: "/me/profiles",
		params: {},
		expected: "/me/profiles",
	},
	{
		title: "a moved route fills one parameter from the request",
		template: "/me/profiles/:profileId",
		params: { profileId: "p1" },
		expected: "/me/profiles/p1",
	},
	{
		title: "a moved route fills many parameters from the request",
		template: "/admin/users/:userId/sessions/:sessionId",
		params: { userId: "u1", sessionId: "s1" },
		expected: "/admin/users/u1/sessions/s1",
	},
	{
		title: "a moved route fills a repeated parameter at every occurrence",
		template: "/a/:id/b/:id",
		params: { id: "v" },
		expected: "/a/v/b/v",
	},
	{
		title: "a moved route fills a parameter at the start of its target path",
		template: ":id/settings",
		params: { id: "v" },
		expected: "v/settings",
	},
	{
		title: "a moved route fills a parameter at the end of its target path",
		template: "/settings/:id",
		params: { id: "v" },
		expected: "/settings/v",
	},
	{
		title: "a moved route with an empty target path stays empty",
		template: "",
		params: {},
		expected: "",
	},
	{
		title: "a moved route percent-encodes a space in a parameter value",
		template: "/me/profiles/:profileId",
		params: { profileId: "a b" },
		expected: "/me/profiles/a%20b",
	},
	{
		title: "a moved route percent-encodes a slash in a parameter value",
		template: "/me/profiles/:profileId",
		params: { profileId: "a/b" },
		expected: "/me/profiles/a%2Fb",
	},
	{
		title: "a moved route percent-encodes unicode in a parameter value",
		template: "/me/profiles/:profileId",
		params: { profileId: "héllo→" },
		expected: "/me/profiles/h%C3%A9llo%E2%86%92",
	},
	{
		title: "a moved route leaves an empty segment for an empty parameter value",
		template: "/me/profiles/:profileId/settings",
		params: { profileId: "" },
		expected: "/me/profiles//settings",
	},
	{
		title: "a moved route leaves an empty segment for a parameter the request does not carry",
		template: "/me/profiles/:profileId/settings",
		params: {},
		expected: "/me/profiles//settings",
	},
];

for (const row of CASES) {
	test(row.title, () => {
		const parts: RequestParts = { params: row.params, query: new URLSearchParams(), rawQuery: "", body: undefined, cookie: "" };

		const result = moved("GET", row.template, row.template).to(parts);

		expect(result.path).toBe(row.expected);
	});
}
