import { expect, test } from "bun:test";

import { queryRecord, type Target, targetRequest } from "./api-1-6.utils";

interface TargetRequestCase {
	title: string;
	sourceUrl: string;
	sourceHeaders?: Record<string, string> | undefined;
	target: Target;
	expectedUrl: string;
	expectedMethod: string;
	expectedContentType: string | null;
	expectedAcceptEncoding: string | null;
	expectedBodyText: string;
}

const CASES: TargetRequestCase[] = [
	{
		title: "a GET rewrite lands on the 1.7 path with the caller's query serialized",
		sourceUrl: "http://localhost:3030/v1/profiles/p1?x=1&y=2",
		target: { method: "GET", path: "/me/profiles/p1", query: { x: "1", y: "2" } },
		expectedUrl: "http://localhost:3030/v1/me/profiles/p1?x=1&y=2",
		expectedMethod: "GET",
		expectedContentType: null,
		expectedAcceptEncoding: null,
		expectedBodyText: "",
	},
	{
		title: "percent-encoded path characters reach the 1.7 route as sent",
		sourceUrl: "http://localhost/v1/x",
		target: { method: "GET", path: "/me/profiles/a%20b%2Fc%3Fd%23e" },
		expectedUrl: "http://localhost/v1/me/profiles/a%20b%2Fc%3Fd%23e",
		expectedMethod: "GET",
		expectedContentType: null,
		expectedAcceptEncoding: null,
		expectedBodyText: "",
	},
	{
		title: "a dot-dot path segment collapses as it did under URL parsing",
		sourceUrl: "http://localhost/v1/x",
		target: { method: "GET", path: "/me/profiles/%2e%2E/x" },
		expectedUrl: "http://localhost/v1/me/x",
		expectedMethod: "GET",
		expectedContentType: null,
		expectedAcceptEncoding: null,
		expectedBodyText: "",
	},
	{
		title: "a raw space in the target path is percent-encoded",
		sourceUrl: "http://localhost/v1/x",
		target: { method: "GET", path: "/me/a b/c" },
		expectedUrl: "http://localhost/v1/me/a%20b/c",
		expectedMethod: "GET",
		expectedContentType: null,
		expectedAcceptEncoding: null,
		expectedBodyText: "",
	},
	{
		title: "a non-ASCII character in the target path is percent-encoded as UTF-8",
		sourceUrl: "http://localhost/v1/x",
		target: { method: "GET", path: "/ext/p/aé→" },
		expectedUrl: "http://localhost/v1/ext/p/a%C3%A9%E2%86%92",
		expectedMethod: "GET",
		expectedContentType: null,
		expectedAcceptEncoding: null,
		expectedBodyText: "",
	},
	{
		title: "an empty target query leaves no query string on the 1.7 URL",
		sourceUrl: "http://localhost/v1/x?a=1",
		target: { method: "GET", path: "/me/x", query: {} },
		expectedUrl: "http://localhost/v1/me/x",
		expectedMethod: "GET",
		expectedContentType: null,
		expectedAcceptEncoding: null,
		expectedBodyText: "",
	},
	{
		title: "a raw query reaches the 1.7 route exactly as sent, duplicates and encodings included",
		sourceUrl: "http://localhost/v1/x?old=1",
		target: { method: "GET", path: "/me/x", rawQuery: "q=a%20b+c&dup=1&dup=2&bare&empty=&uni=h%C3%A9llo%E2%86%92" },
		expectedUrl: "http://localhost/v1/me/x?q=a%20b+c&dup=1&dup=2&bare&empty=&uni=h%C3%A9llo%E2%86%92",
		expectedMethod: "GET",
		expectedContentType: null,
		expectedAcceptEncoding: null,
		expectedBodyText: "",
	},
	{
		title: "an empty raw query leaves no query string on the 1.7 URL",
		sourceUrl: "http://localhost/v1/x?a=1",
		target: { method: "GET", path: "/me/x", rawQuery: "" },
		expectedUrl: "http://localhost/v1/me/x",
		expectedMethod: "GET",
		expectedContentType: null,
		expectedAcceptEncoding: null,
		expectedBodyText: "",
	},
	{
		title: "a raw query wins over a record query when a target carries both",
		sourceUrl: "http://localhost/v1/x?a=1",
		target: { method: "GET", path: "/me/x", query: { record: "1" }, rawQuery: "raw=1&raw=2" },
		expectedUrl: "http://localhost/v1/me/x?raw=1&raw=2",
		expectedMethod: "GET",
		expectedContentType: null,
		expectedAcceptEncoding: null,
		expectedBodyText: "",
	},
	{
		title: "a raw query survives a target path that needs URL parsing",
		sourceUrl: "http://localhost/v1/x",
		target: { method: "GET", path: "/me/a b/c", rawQuery: "q=a%20b&dup=1&dup=2&bare" },
		expectedUrl: "http://localhost/v1/me/a%20b/c?q=a%20b&dup=1&dup=2&bare",
		expectedMethod: "GET",
		expectedContentType: null,
		expectedAcceptEncoding: null,
		expectedBodyText: "",
	},
	{
		title: "a raw query sits before the caller's fragment on the 1.7 URL",
		sourceUrl: "http://localhost/v1/x?y=1#frag",
		target: { method: "GET", path: "/me/x", rawQuery: "y=9&y=8" },
		expectedUrl: "http://localhost/v1/me/x?y=9&y=8#frag",
		expectedMethod: "GET",
		expectedContentType: null,
		expectedAcceptEncoding: null,
		expectedBodyText: "",
	},
	{
		title: "encoded query values serialize exactly as URLSearchParams serializes them",
		sourceUrl: "http://localhost/v1/x",
		target: {
			method: "GET",
			path: "/search",
			query: { q: "a b&c=d?e#f", tilde: "~", star: "*", plus: "a+b", uni: "héllo→", empty: "", "sp ace": "v v" },
		},
		expectedUrl: "http://localhost/v1/search?q=a+b%26c%3Dd%3Fe%23f&tilde=%7E&star=*&plus=a%2Bb&uni=h%C3%A9llo%E2%86%92&empty=&sp+ace=v+v",
		expectedMethod: "GET",
		expectedContentType: null,
		expectedAcceptEncoding: null,
		expectedBodyText: "",
	},
	{
		title: "a fragment on the caller's URL stays after the rewritten query",
		sourceUrl: "http://localhost/v1/x?y=1#frag",
		target: { method: "GET", path: "/me/x", query: { y: "2" } },
		expectedUrl: "http://localhost/v1/me/x?y=2#frag",
		expectedMethod: "GET",
		expectedContentType: null,
		expectedAcceptEncoding: null,
		expectedBodyText: "",
	},
	{
		title: "a fragment on the caller's URL stays when the target carries no query",
		sourceUrl: "http://localhost/v1/x#frag/with?chars",
		target: { method: "GET", path: "/me/x" },
		expectedUrl: "http://localhost/v1/me/x#frag/with?chars",
		expectedMethod: "GET",
		expectedContentType: null,
		expectedAcceptEncoding: null,
		expectedBodyText: "",
	},
	{
		title: "a source URL with no path rewrites onto the 1.7 path",
		sourceUrl: "http://localhost:8080",
		target: { method: "GET", path: "/me/x", query: { a: "1" } },
		expectedUrl: "http://localhost:8080/v1/me/x?a=1",
		expectedMethod: "GET",
		expectedContentType: null,
		expectedAcceptEncoding: null,
		expectedBodyText: "",
	},
	{
		title: "a trailing slash on the target path stays on the 1.7 URL",
		sourceUrl: "http://localhost/v1/x/",
		target: { method: "GET", path: "/me/x/", query: { a: "1" } },
		expectedUrl: "http://localhost/v1/me/x/?a=1",
		expectedMethod: "GET",
		expectedContentType: null,
		expectedAcceptEncoding: null,
		expectedBodyText: "",
	},
	{
		title: "an IPv6 authority survives the rewrite unchanged",
		sourceUrl: "http://[::1]:3000/v1/x?y=1",
		target: { method: "GET", path: "/me/x", query: { y: "1" } },
		expectedUrl: "http://[::1]:3000/v1/me/x?y=1",
		expectedMethod: "GET",
		expectedContentType: null,
		expectedAcceptEncoding: null,
		expectedBodyText: "",
	},
	{
		title: "a bodyless GET target drops the caller's content type and keeps its other headers",
		sourceUrl: "http://localhost/v1/x",
		sourceHeaders: { "content-type": "application/json", "accept-encoding": "gzip" },
		target: { method: "GET", path: "/me/x" },
		expectedUrl: "http://localhost/v1/me/x",
		expectedMethod: "GET",
		expectedContentType: null,
		expectedAcceptEncoding: "gzip",
		expectedBodyText: "",
	},
	{
		title: "a reshaped JSON body reaches the 1.7 route as JSON with a JSON content type",
		sourceUrl: "http://localhost/v1/x",
		sourceHeaders: { "content-type": "text/plain" },
		target: { method: "POST", path: "/me/x", body: { jobIds: ["j1"] } },
		expectedUrl: "http://localhost/v1/me/x",
		expectedMethod: "POST",
		expectedContentType: "application/json",
		expectedAcceptEncoding: null,
		expectedBodyText: '{"jobIds":["j1"]}',
	},
	{
		title: "a 1.6 route that becomes a DELETE still forwards its JSON body",
		sourceUrl: "http://localhost/v1/x",
		sourceHeaders: { "content-type": "application/json" },
		target: { method: "DELETE", path: "/admin/plugins/p1/config", body: { keys: ["theme"] } },
		expectedUrl: "http://localhost/v1/admin/plugins/p1/config",
		expectedMethod: "DELETE",
		expectedContentType: "application/json",
		expectedAcceptEncoding: null,
		expectedBodyText: '{"keys":["theme"]}',
	},
];

for (const row of CASES) {
	test(row.title, async () => {
		const init: RequestInit = row.sourceHeaders ? { headers: row.sourceHeaders } : {};
		const source = new Request(row.sourceUrl, init);
		const result = targetRequest(source, row.target, new ArrayBuffer(0));

		expect(result.method).toBe(row.expectedMethod);
		expect(result.url).toBe(row.expectedUrl);
		expect(result.headers.get("content-type")).toBe(row.expectedContentType);
		expect(result.headers.get("accept-encoding")).toBe(row.expectedAcceptEncoding);
		expect(await result.text()).toBe(row.expectedBodyText);
	});
}

test("repeated query keys keep their last value through a moved route's query", () => {
	const source = new Request("http://localhost/v1/profiles/p1?x=1&x=2");
	const result = targetRequest(
		source,
		{ method: "GET", path: "/me/profiles/p1", query: queryRecord(new URL(source.url).searchParams) },
		new ArrayBuffer(0),
	);

	expect(result.url).toBe("http://localhost/v1/me/profiles/p1?x=2");
});

test("a target body identical to the caller's parsed body forwards the caller's bytes untouched", async () => {
	const body = { token: "t" };
	const source = new Request("http://localhost/v1/x", { method: "POST", headers: { "content-type": "application/json" } });
	const upload = new TextEncoder().encode('{ "token": "t" }').buffer;
	const result = targetRequest(source, { method: "POST", path: "/me/x", body }, upload, { callerBody: body });

	expect(result.url).toBe("http://localhost/v1/me/x");
	expect(result.headers.get("content-type")).toBe("application/json");
	expect(await result.text()).toBe('{ "token": "t" }');
});

test("a passthrough target forwards the caller's bytes untouched, whitespace included", async () => {
	const sent = '{ "type" : "web-push",  "token": "t" }';
	const bytes = new TextEncoder().encode(sent).buffer;
	const source = new Request("http://localhost/v1/x", { method: "POST", headers: { "content-type": "application/json" } });
	const result = targetRequest(source, { method: "POST", path: "/me/x", passthrough: true }, bytes);

	expect(result.headers.get("content-type")).toBe("application/json");
	expect(result.headers.get("content-length")).toBe(String(bytes.byteLength));
	expect(await result.text()).toBe(sent);
});

test("a passthrough target with an empty body sends no body, as an empty JSON text did before", async () => {
	const source = new Request("http://localhost/v1/x", { method: "POST", headers: { "content-type": "application/json" } });
	const result = targetRequest(source, { method: "POST", path: "/me/x", passthrough: true }, new ArrayBuffer(0));

	expect(result.headers.get("content-type")).toBeNull();
	expect(result.headers.get("content-length")).toBeNull();
	expect(await result.text()).toBe("");
});

test("a passthrough target with a whitespace-only body sends no body, as it parsed to nothing before", async () => {
	const source = new Request("http://localhost/v1/x", { method: "POST", headers: { "content-type": "application/json" } });
	const result = targetRequest(source, { method: "POST", path: "/me/x", passthrough: true }, new TextEncoder().encode(" \n\t ").buffer);

	expect(result.headers.get("content-type")).toBeNull();
	expect(await result.text()).toBe("");
});

// Parity fact from the 1.6 contract, not from today's code: v1.6.1 answered malformed JSON with a 400
// `validation.invalid_request` carrying no details, so the bytes are forwarded as sent, not dropped.
test("a malformed JSON body is forwarded as sent instead of being dropped", async () => {
	const sent = '{"truncated":';
	const bytes = new TextEncoder().encode(sent).buffer;
	const source = new Request("http://localhost/v1/x", { method: "POST", headers: { "content-type": "application/json" } });
	const result = targetRequest(source, { method: "POST", path: "/me/x", passthrough: true }, bytes);

	expect(result.headers.get("content-type")).toBe("application/json");
	expect(await result.text()).toBe(sent);
});

test("a raw upload reaches its 1.7 route byte for byte with its content type", async () => {
	const source = new Request("http://localhost/v1/profiles/p1/avatar", {
		method: "POST",
		headers: { "content-type": "application/octet-stream" },
	});
	const upload = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0x61]).buffer;
	const result = targetRequest(source, { method: "PUT", path: "/me/profiles/p1/avatar", raw: true }, upload);

	expect(result.method).toBe("PUT");
	expect(result.url).toBe("http://localhost/v1/me/profiles/p1/avatar");
	expect(result.headers.get("content-type")).toBe("application/octet-stream");
	expect(new Uint8Array(await result.arrayBuffer())).toEqual(new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0x61]));
});

test("a streamed raw upload is forwarded unread and reaches its 1.7 route byte for byte", async () => {
	let pulls = 0;
	const chunks = [new TextEncoder().encode("ab"), new TextEncoder().encode("cd")];
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			const chunk = chunks[pulls++];
			if (chunk === undefined) controller.close();
			else controller.enqueue(chunk);
		},
	});
	const init: RequestInit & { duplex: "half" } = {
		method: "POST",
		headers: { "content-type": "application/octet-stream" },
		body,
		duplex: "half",
	};
	const source = new Request("http://localhost/v1/profiles/p1/avatar", init);
	const stream = source.body;
	if (stream === null) throw new Error("Expected the source request to carry a stream body");
	const result = targetRequest(source, { method: "PUT", path: "/me/profiles/p1/avatar", raw: true }, stream);

	// The non-read itself is the invariant: forwarding a stream must not pull the caller's body.
	expect(pulls).toBe(0);
	expect(result.method).toBe("PUT");
	expect(result.url).toBe("http://localhost/v1/me/profiles/p1/avatar");
	expect(result.headers.get("content-type")).toBe("application/octet-stream");
	expect(await result.text()).toBe("abcd");
});

test("a streamed raw upload keeps the caller's content-length because its bytes are unchanged", async () => {
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			controller.enqueue(new TextEncoder().encode("hello"));
			controller.close();
		},
	});
	const init: RequestInit & { duplex: "half" } = {
		method: "POST",
		headers: { "content-type": "application/octet-stream", "content-length": "5" },
		body,
		duplex: "half",
	};
	const source = new Request("http://localhost/v1/profiles/p1/avatar", init);
	const stream = source.body;
	if (stream === null) throw new Error("Expected the source request to carry a stream body");
	const result = targetRequest(source, { method: "PUT", path: "/me/profiles/p1/avatar", raw: true }, stream);

	expect(result.headers.get("content-length")).toBe("5");
	expect(result.headers.get("content-type")).toBe("application/octet-stream");
	expect(await result.text()).toBe("hello");
});

test("a reshaped JSON body declares its new byte length instead of the caller's", async () => {
	const source = new Request("http://localhost/v1/x", {
		method: "POST",
		headers: { "content-type": "application/json", "content-length": "999" },
		body: "{}",
	});
	const result = targetRequest(source, { method: "POST", path: "/me/x", body: { jobIds: ["j1"] } }, new ArrayBuffer(0));

	expect(result.headers.get("content-length")).toBe(String(Buffer.byteLength('{"jobIds":["j1"]}')));
	expect(await result.text()).toBe('{"jobIds":["j1"]}');
});

test("a buffered raw upload declares its byte length", async () => {
	const source = new Request("http://localhost/v1/profiles/p1/avatar", {
		method: "POST",
		headers: { "content-type": "application/octet-stream", "content-length": "999" },
	});
	const result = targetRequest(source, { method: "PUT", path: "/me/profiles/p1/avatar", raw: true }, new Uint8Array([1, 2, 3, 4]).buffer);

	expect(result.headers.get("content-length")).toBe("4");
	expect(new Uint8Array(await result.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
});

test("a target whose answer will be parsed never asks for compressed bytes", () => {
	const source = new Request("http://localhost/v1/x", { headers: { "accept-encoding": "gzip, br" } });
	const result = targetRequest(source, { method: "GET", path: "/me/x" }, new ArrayBuffer(0), { parseAnswer: true });

	expect(result.url).toBe("http://localhost/v1/me/x");
	expect(result.headers.get("accept-encoding")).toBeNull();
});

test("mutating a dispatched request's headers leaves the caller's headers unchanged", () => {
	const source = new Request("http://localhost/v1/x", { headers: { "x-a": "1" } });
	const result = targetRequest(source, { method: "GET", path: "/me/x", rawQuery: "q=1" }, new ArrayBuffer(0));

	result.headers.set("x-a", "changed");

	expect(result.headers.get("x-a")).toBe("changed");
	expect(source.headers.get("x-a")).toBe("1");
});
