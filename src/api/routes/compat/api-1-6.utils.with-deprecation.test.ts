import { expect, test } from "bun:test";

import { withDeprecation } from "./api-1-6.utils";

test("the deprecation mark is set on the dispatched answer itself", () => {
	const input = Response.json({ ok: true });

	const result = withDeprecation(input);

	expect(result).toBe(input);
	expect(input.headers.get("deprecation")).toBe("true");
});

test("a 200 legacy answer carries deprecation true and keeps its JSON body and headers", async () => {
	const input = Response.json({ ok: true, total: 2 }, { headers: { "x-custom": "abc" } });

	const result = withDeprecation(input);

	expect(result.status).toBe(200);
	expect(result.headers.get("deprecation")).toBe("true");
	expect(result.headers.get("content-type")).toBe("application/json;charset=utf-8");
	expect(result.headers.get("x-custom")).toBe("abc");
	expect(await result.text()).toBe('{"ok":true,"total":2}');
});

test("a 204 legacy answer carries deprecation true with an empty body", async () => {
	const result = withDeprecation(new Response(null, { status: 204, headers: { "x-custom": "abc" } }));

	expect(result.status).toBe(204);
	expect(result.headers.get("deprecation")).toBe("true");
	expect(result.headers.get("x-custom")).toBe("abc");
	expect(await result.text()).toBe("");
});

test("a 304 legacy answer carries deprecation true and keeps its etag", async () => {
	const result = withDeprecation(new Response(null, { status: 304, headers: { etag: '"e304"', "cache-control": "private, no-cache" } }));

	expect(result.status).toBe(304);
	expect(result.headers.get("deprecation")).toBe("true");
	expect(result.headers.get("etag")).toBe('"e304"');
	expect(result.headers.get("cache-control")).toBe("private, no-cache");
	expect(await result.text()).toBe("");
});

test("a redirect legacy answer carries deprecation true and keeps its location", async () => {
	const result = withDeprecation(Response.redirect("https://example.com/next?x=1", 302));

	expect(result.status).toBe(302);
	expect(result.headers.get("deprecation")).toBe("true");
	expect(result.headers.get("location")).toBe("https://example.com/next?x=1");
	expect(await result.text()).toBe("");
});

test("an error-envelope legacy answer carries deprecation true and keeps its code", async () => {
	const input = Response.json(
		{ type: "about:blank", title: "Not Found", status: 404, code: "media.not_found", params: { id: "m1" } },
		{ status: 404, headers: { "x-request-id": "req-404" } },
	);

	const result = withDeprecation(input);

	expect(result.status).toBe(404);
	expect(result.headers.get("deprecation")).toBe("true");
	expect(result.headers.get("x-request-id")).toBe("req-404");
	expect(await result.text()).toBe('{"type":"about:blank","title":"Not Found","status":404,"code":"media.not_found","params":{"id":"m1"}}');
});

test("a streamed legacy answer carries deprecation true and keeps every chunk", async () => {
	const encoder = new TextEncoder();
	const input = new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode("chunk-1|"));
				controller.enqueue(encoder.encode("chunk-2"));
				controller.close();
			},
		}),
		{ headers: { "content-type": "text/plain; charset=utf-8", "x-stream": "yes" } },
	);

	const result = withDeprecation(input);

	expect(result.status).toBe(200);
	expect(result.headers.get("deprecation")).toBe("true");
	expect(result.headers.get("x-stream")).toBe("yes");
	expect(await result.text()).toBe("chunk-1|chunk-2");
});

test("a HEAD legacy answer carries deprecation true and keeps its content length with no body", async () => {
	const result = withDeprecation(
		new Response(null, { status: 200, headers: { "content-length": "42", "content-type": "application/json" } }),
	);

	expect(result.status).toBe(200);
	expect(result.headers.get("deprecation")).toBe("true");
	expect(result.headers.get("content-length")).toBe("42");
	expect(result.headers.get("content-type")).toBe("application/json");
	expect(await result.text()).toBe("");
});

test("a compressed legacy answer carries deprecation true and keeps its encoding and bytes", async () => {
	const result = withDeprecation(
		new Response(new Uint8Array([31, 139, 8, 0, 99]), {
			headers: { "content-encoding": "gzip", "content-length": "5", "content-type": "application/json" },
		}),
	);

	expect(result.status).toBe(200);
	expect(result.headers.get("deprecation")).toBe("true");
	expect(result.headers.get("content-encoding")).toBe("gzip");
	expect(result.headers.get("content-length")).toBe("5");
	expect(new Uint8Array(await result.arrayBuffer())).toEqual(new Uint8Array([31, 139, 8, 0, 99]));
});

test("a legacy answer with two cookies keeps both cookies beside deprecation true", () => {
	const headers = new Headers();
	headers.append("set-cookie", "a=1; Path=/");
	headers.append("set-cookie", "b=2; Path=/");
	const input = new Response("ok", { headers });

	const result = withDeprecation(input);

	expect(result.headers.get("deprecation")).toBe("true");
	expect(result.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
});
