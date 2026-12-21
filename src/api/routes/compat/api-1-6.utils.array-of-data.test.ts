import { expect, test } from "bun:test";

import { TITLE_REWRITES } from "./api-1-6-title.definitions";
import { arrayOfDataReply, type RequestParts, type Rewrite } from "./api-1-6.utils";

/** A Page answer in the real key order, as the 1.7 routes serialize it. */
function pageText(rows: unknown[]): string {
	return JSON.stringify({ page: 1, limit: 50, total: rows.length, totalPages: rows.length === 0 ? 0 : 1, data: rows, hasMore: false });
}

interface ArrayReplyCase {
	title: string;
	input: string;
	expected: string;
}

const DATA_CASES: ArrayReplyCase[] = [
	{ title: "a Page reply with no rows answers an empty array", input: pageText([]), expected: "[]" },
	{
		title: "a Page reply answers its rows as a plain array",
		input: pageText([{ id: "n-1" }, { id: "n-2" }]),
		expected: '[{"id":"n-1"},{"id":"n-2"}]',
	},
	{
		title: "a row carrying a nested hasMore before the page hasMore keeps every row",
		input: pageText([{ hasMore: true, inner: { hasMore: false, data: [1] } }, { id: "n-2" }]),
		expected: '[{"hasMore":true,"inner":{"hasMore":false,"data":[1]}},{"id":"n-2"}]',
	},
	{
		title: "rows carrying the data word, brackets, quotes and backslashes keep their exact text",
		input: pageText([{ data: "[", s: String.raw`a"b\c`, arr: ["]", "{", "data"] }]),
		expected: String.raw`[{"data":"[","s":"a\"b\\c","arr":["]","{","data"]}]`,
	},
	{ title: "rows carrying unicode keep their exact text", input: pageText([{ t: "héllo→🎬" }]), expected: '[{"t":"héllo→🎬"}]' },
	{
		title: "a Page reply whose data key comes first answers its data array",
		input: '{"data":[{"id":"n-1"}],"page":1,"limit":50,"total":1,"totalPages":1,"hasMore":false}',
		expected: '[{"id":"n-1"}]',
	},
	{
		title: "a Page reply without a data key answers an empty array",
		input: '{"page":1,"limit":50,"total":0,"totalPages":0,"hasMore":false}',
		expected: "[]",
	},
	{
		title: "a Page reply whose data is an object answers an empty array",
		input: '{"page":1,"data":{"id":"n-1"},"hasMore":false}',
		expected: "[]",
	},
	{
		title: "a Page reply whose data is a string answers an empty array",
		input: '{"page":1,"data":"n-1","hasMore":false}',
		expected: "[]",
	},
	{
		title: "a Page reply with duplicate data keys answers the last data array",
		input: '{"page":1,"data":[{"id":"first"}],"data":[{"id":"last"}],"hasMore":false}',
		expected: '[{"id":"last"}]',
	},
	{
		title: "a Page reply with an escaped data key name answers its data array",
		input: String.raw`{"page":1,"\u0064ata":[{"id":"n-1"}],"hasMore":false}`,
		expected: '[{"id":"n-1"}]',
	},
	{
		title: "a non-compact Page reply answers the compact form of its data array",
		input: '{ "page" : 1 , "data" : [ { "id" : "n-1" } ] , "hasMore" : false }',
		expected: '[{"id":"n-1"}]',
	},
];

for (const row of DATA_CASES) {
	test(row.title, async () => {
		const response = await arrayOfDataReply(new Response(row.input));

		expect(response.status).toBe(200);
		expect(await response.text()).toBe(row.expected);
	});
}

test("a refused Page reply passes its status and body through unchanged", async () => {
	const response = await arrayOfDataReply(new Response('{"code":"entity.not_found"}', { status: 404 }));

	expect(response.status).toBe(404);
	expect(await response.text()).toBe('{"code":"entity.not_found"}');
});

const PARTS: RequestParts = { params: {}, query: new URLSearchParams(), rawQuery: "", body: undefined, cookie: "" };

function replyOf(from: string): NonNullable<Rewrite["reply"]> {
	for (const entry of TITLE_REWRITES) {
		if (entry.from === from && "reply" in entry && entry.reply !== undefined) return entry.reply;
	}
	throw new Error(`No legacy reply for ${from}`);
}

interface PlanReplyCase {
	title: string;
	input: string;
	expected: string;
}

const PLAN_CASES: PlanReplyCase[] = [
	{
		title: "the smart plan answers only its plan object from the queue result",
		input: '{"plan":{"metadataId":"m-1","queue":[{"episodeId":"e-1"}]},"results":[{"id":"r-1","ok":true}]}',
		expected: '{"metadataId":"m-1","queue":[{"episodeId":"e-1"}]}',
	},
	{
		title: "a plan carrying brackets, quotes and a nested hasMore keeps its exact text",
		input: '{"plan":{"s":"}{][","inner":{"hasMore":true}},"results":[]}',
		expected: '{"s":"}{][","inner":{"hasMore":true}}',
	},
	{
		title: "a smart plan answer without a plan object answers the whole result",
		input: '{"metadataId":"m-1","total":2,"queue":[]}',
		expected: '{"metadataId":"m-1","total":2,"queue":[]}',
	},
	{
		title: "a smart plan whose plan is a string answers the whole result",
		input: '{"plan":"later","other":1}',
		expected: '{"plan":"later","other":1}',
	},
	{
		title: "a smart plan answer with duplicate plan keys answers the last plan object",
		input: '{"plan":{"a":1},"plan":{"b":2},"results":[]}',
		expected: '{"b":2}',
	},
];

for (const row of PLAN_CASES) {
	test(row.title, async () => {
		const response = await replyOf("/downloads/smart/:metadataId/plan")(new Response(row.input), PARTS);

		expect(response.status).toBe(200);
		expect(await response.text()).toBe(row.expected);
	});
}

test("the sidecar assets reply answers its Page rows as a plain array", async () => {
	const response = await replyOf("/libraries/:libraryId/metadata-sidecars/assets")(new Response(pageText([{ id: "asset-1" }])), PARTS);

	expect(response.status).toBe(200);
	expect(await response.text()).toBe('[{"id":"asset-1"}]');
});
