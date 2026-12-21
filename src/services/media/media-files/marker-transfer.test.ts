import { describe, expect, test } from "bun:test";

import type { MediaMarker } from "@reelvault/sdk/common";

import { groupMarkersByMediaFile, MARKER_TRANSFER_MAX_LINES, parseMarkersNdjson, serializeMarkersNdjson } from "./marker-transfer.utils";

function marker(overrides: Partial<MediaMarker> = {}): MediaMarker {
	return {
		id: "marker-1",
		mediaFileId: "file-1",
		type: "intro",
		startSeconds: 0,
		endSeconds: 42.5,
		label: null,
		source: "manual",
		pluginId: null,
		createdAt: "2026-10-01T00:00:00.000Z",
		updatedAt: "2026-10-01T00:00:00.000Z",
		...overrides,
	};
}

async function validationCode(action: () => Promise<unknown>): Promise<unknown> {
	try {
		await action();
	} catch (error) {
		return (error as { code?: unknown }).code;
	}

	return undefined;
}

describe("marker NDJSON transfer", () => {
	test("serializes one marker per line without server-owned fields and reads it back", async () => {
		const text = await serializeMarkersNdjson([
			marker(),
			marker({ id: "marker-2", mediaFileId: "file-2", type: "credits", label: "Ending" }),
		]);

		expect(text.endsWith("\n")).toBe(true);
		expect(text).not.toContain("createdAt");
		expect(text).not.toContain('"id"');

		const entries = await parseMarkersNdjson(text);
		expect(entries).toEqual([
			{
				mediaFileId: "file-1",
				marker: { type: "intro", startSeconds: 0, endSeconds: 42.5, source: "manual" },
			},
			{
				mediaFileId: "file-2",
				marker: { type: "credits", startSeconds: 0, endSeconds: 42.5, label: "Ending", source: "manual" },
			},
		]);
	});

	test("an empty export is an empty file", async () => {
		expect(await serializeMarkersNdjson([])).toBe("");
		expect(await parseMarkersNdjson("")).toEqual([]);
	});

	test("writes the exact NDJSON line format", async () => {
		expect(await serializeMarkersNdjson([marker({ label: null, pluginId: "tmdb" })])).toBe(
			'{"mediaFileId":"file-1","type":"intro","startSeconds":0,"endSeconds":42.5,"label":null,"source":"manual","pluginId":"tmdb"}\n',
		);
	});

	test("refuses the whole file when a line is invalid, naming the line", async () => {
		const text = `${JSON.stringify({ mediaFileId: "file-1", type: "intro", startSeconds: 0, endSeconds: 5 })}\nnot json\n`;

		await expect(parseMarkersNdjson(text)).rejects.toThrow(
			expect.objectContaining({
				category: "validation",
				code: "media.markers_import_invalid",
				params: { line: 2, reason: "not_json" },
			}),
		);
	});

	test("rejects a missing media file id, an unknown type and an end before the start", async () => {
		await expect(parseMarkersNdjson(JSON.stringify({ type: "intro", startSeconds: 0, endSeconds: 5 }))).rejects.toThrow(
			expect.objectContaining({
				category: "validation",
				code: "media.markers_import_invalid",
				params: { line: 1, reason: "media_file_id_missing" },
			}),
		);
		await expect(parseMarkersNdjson(JSON.stringify({ mediaFileId: "f", type: "ending", startSeconds: 0, endSeconds: 5 }))).rejects.toThrow(
			expect.objectContaining({
				category: "validation",
				code: "media.markers_import_invalid",
				params: { line: 1, reason: "invalid_marker" },
			}),
		);
		await expect(parseMarkersNdjson(JSON.stringify({ mediaFileId: "f", type: "intro", startSeconds: 9, endSeconds: 5 }))).rejects.toThrow(
			expect.objectContaining({
				category: "validation",
				code: "media.markers_import_invalid",
				params: { line: 1, reason: "end_before_start" },
			}),
		);
	});

	test("nulls from an export mean unset, so they do not fail the import", async () => {
		const [entry] = await parseMarkersNdjson(
			JSON.stringify({ mediaFileId: "f", type: "recap", startSeconds: 1, endSeconds: 2, label: null, pluginId: null }),
		);

		expect(entry?.marker).toEqual({ type: "recap", startSeconds: 1, endSeconds: 2 });
	});

	test("groups markers by media file in file order", async () => {
		const entries = await parseMarkersNdjson(
			[
				JSON.stringify({ mediaFileId: "a", type: "intro", startSeconds: 0, endSeconds: 1 }),
				JSON.stringify({ mediaFileId: "b", type: "recap", startSeconds: 0, endSeconds: 1 }),
				JSON.stringify({ mediaFileId: "a", type: "credits", startSeconds: 2, endSeconds: 3 }),
			].join("\n"),
		);

		const grouped = groupMarkersByMediaFile(entries);

		expect([...grouped.keys()]).toEqual(["a", "b"]);
		expect(grouped.get("a")?.map((item) => item.type)).toEqual(["intro", "credits"]);
	});

	test("refuses a file past the line cap", async () => {
		const line = JSON.stringify({ mediaFileId: "f", type: "intro", startSeconds: 0, endSeconds: 1 });
		const text = Array.from({ length: MARKER_TRANSFER_MAX_LINES + 1 }, () => line).join("\n");

		expect(await validationCode(() => parseMarkersNdjson(text))).toBe("media.markers_import_too_large");
	});

	test("hands the event loop back between parse slices", async () => {
		const line = JSON.stringify({ mediaFileId: "f", type: "intro", startSeconds: 0, endSeconds: 1 });
		const text = Array.from({ length: MARKER_TRANSFER_MAX_LINES }, () => line).join("\n");

		// Every macrotask the parser lets run counts one turn: a parse that never yields
		// leaves the counter at its first tick no matter how long it held the loop.
		let turns = 0;
		let running = true;
		const tick = () => {
			turns++;
			if (running) setImmediate(tick);
		};
		setImmediate(tick);

		const entries = await parseMarkersNdjson(text);
		running = false;

		expect(entries).toHaveLength(50_000);
		expect(turns).toBeGreaterThan(1);
	});

	test("hands the event loop back between export slices", async () => {
		const markers = Array.from({ length: MARKER_TRANSFER_MAX_LINES }, (_, index) => marker({ id: `marker-${index}` }));

		let turns = 0;
		let running = true;
		const tick = () => {
			turns++;
			if (running) setImmediate(tick);
		};
		setImmediate(tick);

		const text = await serializeMarkersNdjson(markers);
		running = false;

		expect(text.split("\n")).toHaveLength(50_001);
		expect(turns).toBeGreaterThan(1);
	});
});
