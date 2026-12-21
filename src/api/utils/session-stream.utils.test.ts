import { afterEach, describe, expect, test } from "bun:test";

import { playlistService } from "@/modules/streaming/playlist/playlist.service";
import { segmentService } from "@/modules/streaming/segments/segment.service";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { type PlaylistRequestTimeout, serveSessionPlaylist, serveSessionSegment } from "./session-stream.utils";

const stubs: Array<{ restore(): void }> = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

function stubSegmentBytes(): void {
	stubs.push(stubMethod(segmentService, "get", async () => new Blob(["0123456789"])));
}

/** Records every per-request timeout change so a test can pin the raise and the restore. */
function recordingTimeout(): { calls: number[]; server: PlaylistRequestTimeout } {
	const calls: number[] = [];

	return { calls, server: { timeout: (_request, seconds) => calls.push(seconds) } };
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

	test("extends the request idle timeout before waiting for a segment and restores it after", async () => {
		const { calls, server } = recordingTimeout();
		stubs.push(
			stubMethod(segmentService, "get", () => {
				// Observed while the handler waits: the raise must still be in effect.
				expect(calls).toEqual([255]);

				return Promise.resolve(new Blob(["0123456789"]));
			}),
		);

		await serveSessionSegment("session-1", "seg_5.m4s", new Request("http://localhost/seg_5.m4s"), { headers: {} }, server);

		expect(calls).toEqual([255, 30]);
	});

	test("restores the idle timeout when producing a segment fails", async () => {
		const { calls, server } = recordingTimeout();
		stubs.push(stubMethod(segmentService, "get", () => Promise.reject(new Error("segment unavailable"))));

		await expect(
			serveSessionSegment("session-1", "seg_5.m4s", new Request("http://localhost/seg_5.m4s"), { headers: {} }, server),
		).rejects.toThrow("segment unavailable");

		expect(calls).toEqual([255, 30]);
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

describe("serveSessionPlaylist", () => {
	test("extends the request idle timeout while the manifest is produced and restores it after", async () => {
		const { calls, server } = recordingTimeout();
		stubs.push(
			stubMethod(playlistService, "get", () => {
				expect(calls).toEqual([255]);

				return Promise.resolve(new Blob(["#EXTM3U"]));
			}),
		);
		const set: { headers: Record<string, unknown> } = { headers: {} };

		const result = await serveSessionPlaylist("session-1", new Request("http://localhost/playlist"), set, server);

		expect(await result.text()).toBe("#EXTM3U");
		expect(calls).toEqual([255, 30]);
		expect(set.headers).toEqual({ "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store" });
	});

	test("restores the idle timeout when producing the manifest fails", async () => {
		const { calls, server } = recordingTimeout();
		stubs.push(stubMethod(playlistService, "get", () => Promise.reject(new Error("playlist unavailable"))));

		await expect(serveSessionPlaylist("session-1", new Request("http://localhost/playlist"), { headers: {} }, server)).rejects.toThrow(
			"playlist unavailable",
		);

		expect(calls).toEqual([255, 30]);
	});
});
