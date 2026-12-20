import { afterEach, describe, expect, test } from "bun:test";
import { segmentService } from "@/modules/streaming/segments/segment.service";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { serveSessionSegment } from "./session-stream.utils";

const stubs: Array<{ restore(): void }> = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

function stubSegmentBytes(): void {
	stubs.push(stubMethod(segmentService, "get", async () => new Blob(["0123456789"])));
}

describe("serveSessionSegment", () => {
	test("serves the init segment in full with the mp4 content type and immutable caching", async () => {
		stubSegmentBytes();
		const set: { headers: Record<string, unknown> } = { headers: {} };

		const result = await serveSessionSegment("session-1", "init.mp4", new Request("http://localhost/init.mp4"), set);

		expect(result).toBeInstanceOf(Blob);
		expect(await result.text()).toBe("0123456789");
		expect(set.headers).toEqual({
			"Content-Type": "video/mp4",
			"Cache-Control": "private, max-age=3600, immutable",
			"Accept-Ranges": "bytes",
		});
	});

	test("serves a media segment in full with the segment content type and immutable caching", async () => {
		stubSegmentBytes();
		const set: { headers: Record<string, unknown> } = { headers: {} };

		const result = await serveSessionSegment("session-1", "seg_5.m4s", new Request("http://localhost/seg_5.m4s"), set);

		expect(result).toBeInstanceOf(Blob);
		expect(await result.text()).toBe("0123456789");
		expect(set.headers).toEqual({
			"Content-Type": "video/iso.segment",
			"Cache-Control": "private, max-age=3600, immutable",
			"Accept-Ranges": "bytes",
		});
	});

	test("extends the request idle timeout before waiting for a segment", async () => {
		stubSegmentBytes();
		const set: { headers: Record<string, unknown> } = { headers: {} };
		const calls: Array<[Request, number]> = [];
		const server = {
			timeout: (request: Request, seconds: number) => {
				calls.push([request, seconds]);
			},
		};
		const request = new Request("http://localhost/seg_5.m4s");

		await serveSessionSegment("session-1", "seg_5.m4s", request, set, server);

		expect(calls).toEqual([[request, 255]]);
	});

	test("answers a satisfiable byte range with 206, the sliced bytes and the same headers", async () => {
		stubSegmentBytes();
		const set: { headers: Record<string, unknown> } = { headers: {} };

		const result = await serveSessionSegment(
			"session-1",
			"seg_5.m4s",
			new Request("http://localhost/seg_5.m4s", { headers: { range: "bytes=2-4" } }),
			set,
		);

		if (!(result instanceof Response)) throw new Error("expected a ranged response");
		expect(result.status).toBe(206);
		expect(await result.text()).toBe("234");
		expect(Object.fromEntries(result.headers.entries())).toEqual({
			"accept-ranges": "bytes",
			"cache-control": "private, max-age=3600, immutable",
			"content-range": "bytes 2-4/10",
			"content-type": "video/iso.segment",
		});
		expect(set.headers).toEqual({});
	});

	test("answers an unsatisfiable byte range with 416 and the full length", async () => {
		stubSegmentBytes();
		const set: { headers: Record<string, unknown> } = { headers: {} };

		const result = await serveSessionSegment(
			"session-1",
			"seg_5.m4s",
			new Request("http://localhost/seg_5.m4s", { headers: { range: "bytes=99-" } }),
			set,
		);

		if (!(result instanceof Response)) throw new Error("expected a ranged response");
		expect(result.status).toBe(416);
		expect(await result.text()).toBe("");
		expect(Object.fromEntries(result.headers.entries())).toEqual({
			"accept-ranges": "bytes",
			"cache-control": "private, max-age=3600, immutable",
			"content-range": "bytes */10",
			"content-type": "video/iso.segment",
		});
		expect(set.headers).toEqual({});
	});
});
