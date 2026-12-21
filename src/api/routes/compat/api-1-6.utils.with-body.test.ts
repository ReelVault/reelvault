import { expect, test } from "bun:test";

import { withBody } from "./api-1-6-body.utils";
import { lazyRequestParts, moved, type RequestParts, targetRequest } from "./api-1-6.utils";

interface WithBodyTextCase {
	title: string;
	raw: string;
	extra: Record<string, unknown>;
	expectedText: string;
}

/** Every expected text is the literal inner body the 1.6 route dispatched before the text insert existed. */
const CASES: WithBodyTextCase[] = [
	{
		title: "a preview body without dryRun gains it ahead of the caller's keys",
		raw: '{"token":"t","n":1}',
		extra: { dryRun: true },
		expectedText: '{"dryRun":true,"token":"t","n":1}',
	},
	{
		title: "a whitespace-formatted preview body keeps its formatting behind the inserted dryRun",
		raw: '{\n  "token": "t",\n  "n": 1\n}',
		extra: { dryRun: true },
		expectedText: '{"dryRun":true,\n  "token": "t",\n  "n": 1\n}',
	},
	{
		title: "a preview body with leading whitespace gains dryRun after its opening brace",
		raw: '  {"a":1}',
		extra: { dryRun: true },
		expectedText: '  {"dryRun":true,"a":1}',
	},
	{
		title: "an empty-object preview body becomes only the dryRun member",
		raw: "{}",
		extra: { dryRun: true },
		expectedText: '{"dryRun":true}',
	},
	{
		title: "an empty-object preview body with whitespace becomes only the dryRun member",
		raw: "{  }",
		extra: { dryRun: true },
		expectedText: '{"dryRun":true  }',
	},
	{
		title: "a nested dryRun member stays untouched while the top level gains dryRun",
		raw: '{"a":{"dryRun":false},"b":[{"dryRun":false}]}',
		extra: { dryRun: true },
		expectedText: '{"dryRun":true,"a":{"dryRun":false},"b":[{"dryRun":false}]}',
	},
	{
		title: "string contents that look like members do not register as the dryRun key",
		raw: String.raw`{"note":"} \"dryRun\":true {","n":1}`,
		extra: { dryRun: true },
		expectedText: String.raw`{"dryRun":true,"note":"} \"dryRun\":true {","n":1}`,
	},
	{
		title: "escapes and number spellings in caller values reach the inner route exactly as sent",
		raw: String.raw`{"s":"\u0041\n\"q\"","n":-1.5e3}`,
		extra: { dryRun: true },
		expectedText: String.raw`{"dryRun":true,"s":"\u0041\n\"q\"","n":-1.5e3}`,
	},
	{
		title: "a repeated caller key is forwarded behind the inserted dryRun",
		raw: '{"a":1,"a":2}',
		extra: { dryRun: true },
		expectedText: '{"dryRun":true,"a":1,"a":2}',
	},
	{
		title: "an install-all preview body gains target and dryRun ahead of the caller's keys",
		raw: '{"mode":"x"}',
		extra: { target: "all", dryRun: true },
		expectedText: '{"target":"all","dryRun":true,"mode":"x"}',
	},
	{
		title: "a cancel-all body gains all ahead of the caller's keys",
		raw: '{"mode":"x"}',
		extra: { all: true },
		expectedText: '{"all":true,"mode":"x"}',
	},
	{
		title: "a body already carrying dryRun false resolves to dryRun true",
		raw: '{"token":"t","dryRun":false}',
		extra: { dryRun: true },
		expectedText: '{"token":"t","dryRun":true}',
	},
	{
		title: "a body with repeated dryRun members ending false resolves to dryRun true",
		raw: '{"dryRun":true,"a":1,"dryRun":false}',
		extra: { dryRun: true },
		expectedText: '{"dryRun":true,"a":1}',
	},
	{
		title: "a body with repeated dryRun members ending true resolves to dryRun true",
		raw: '{"dryRun":false,"a":1,"dryRun":true}',
		extra: { dryRun: true },
		expectedText: '{"dryRun":true,"a":1}',
	},
	{
		title: "a body whose dryRun key is spelled with an escape resolves to dryRun true",
		raw: String.raw`{"dry\u0052un":false,"a":1}`,
		extra: { dryRun: true },
		expectedText: '{"dryRun":true,"a":1}',
	},
	{
		title: "a body already carrying target resolves to the merged target and dryRun",
		raw: '{"target":"single","mode":"x"}',
		extra: { target: "all", dryRun: true },
		expectedText: '{"target":"all","mode":"x","dryRun":true}',
	},
	{
		title: "an array preview body is replaced by the dryRun body alone",
		raw: "[1,2,3]",
		extra: { dryRun: true },
		expectedText: '{"dryRun":true}',
	},
	{
		title: "a string preview body is replaced by the dryRun body alone",
		raw: '"hello"',
		extra: { dryRun: true },
		expectedText: '{"dryRun":true}',
	},
	{
		title: "an empty preview body is replaced by the dryRun body alone",
		raw: "",
		extra: { dryRun: true },
		expectedText: '{"dryRun":true}',
	},
	{
		title: "a preview body with a missing value is replaced by the dryRun body alone",
		raw: '{"a":}',
		extra: { dryRun: true },
		expectedText: '{"dryRun":true}',
	},
	{
		title: "a preview body with a trailing comma is replaced by the dryRun body alone",
		raw: '{"a":1,}',
		extra: { dryRun: true },
		expectedText: '{"dryRun":true}',
	},
	{
		title: "a preview body with a misspelled literal is replaced by the dryRun body alone",
		raw: '{"a":tru}',
		extra: { dryRun: true },
		expectedText: '{"dryRun":true}',
	},
	{
		title: "a preview body with mismatched brackets is replaced by the dryRun body alone",
		raw: '{"a":[1,2}}',
		extra: { dryRun: true },
		expectedText: '{"dryRun":true}',
	},
	{
		title: "a preview body with trailing garbage is replaced by the dryRun body alone",
		raw: '{"a":1}xyz',
		extra: { dryRun: true },
		expectedText: '{"dryRun":true}',
	},
];

function dispatchedBodyText(raw: string, extra: Record<string, unknown>): Promise<string> {
	const bytes = new TextEncoder().encode(raw).buffer;
	const source = lazyRequestParts({}, "http://localhost/v1/x", "", bytes);
	const target = moved("POST", "/x/preview", "/x", { body: withBody(extra) }).to(source.parts);
	const request = new Request("http://localhost/v1/x", { method: "POST", headers: { "content-type": "application/json" } });
	const dispatched = targetRequest(request, target, bytes, { callerBody: source.parsedBody });

	return dispatched.text();
}

for (const row of CASES) {
	test(row.title, async () => {
		expect(await dispatchedBodyText(row.raw, row.extra)).toBe(row.expectedText);
	});
}

test("a repeated caller key keeps its last value for the inner route", async () => {
	const text = await dispatchedBodyText('{"a":1,"a":2}', { dryRun: true });

	expect(JSON.parse(text)).toEqual({ a: 2, dryRun: true });
});

test("a settings-sized preview body gains dryRun ahead of every setting and keeps each setting's value", async () => {
	const settings: Record<string, unknown> = {};
	for (let i = 0; i < 240; i++) {
		settings[`setting_${i}`] = { enabled: i % 2 === 0, label: `setting-label-${i}-abcdefgh`, value: i * 7 };
	}
	const text = await dispatchedBodyText(JSON.stringify(settings), { dryRun: true });
	const inner: unknown = JSON.parse(text);

	expect(text.startsWith('{"dryRun":true,"setting_0":{"enabled":true,"label":"setting-label-0-abcdefgh","value":0}')).toBe(true);
	expect(Object.keys(inner as Record<string, unknown>).length).toBe(241);
	expect((inner as Record<string, unknown>).setting_239).toEqual({ enabled: false, label: "setting-label-239-abcdefgh", value: 1673 });
});

test("parts built without raw body text resolve dryRun from the parsed merge", async () => {
	const parts: RequestParts = {
		params: {},
		query: new URLSearchParams(),
		rawQuery: "",
		body: { dryRun: false, token: "t" },
		cookie: "",
	};
	const target = moved("POST", "/x/preview", "/x", { body: withBody({ dryRun: true }) }).to(parts);
	const request = new Request("http://localhost/v1/x", { method: "POST", headers: { "content-type": "application/json" } });
	const dispatched = targetRequest(request, target, new ArrayBuffer(0));

	expect(await dispatched.text()).toBe('{"dryRun":true,"token":"t"}');
});
