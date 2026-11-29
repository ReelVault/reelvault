import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { SystemResourcesService } from "@/config/system-resources.service";
import { MIB } from "@/utils/bytes.utils";
import { createFFProbeCache, FFProbeBuilder, ffprobeCacheBudgets, weighFFProbeResult } from "./ffprobe.builder";

afterEach(() => setSystemTime());

/** A probe process that answers with a fixed stdout. */
function probeAnswering(stdout: string) {
	return async () => ({ exitCode: 0, stdout, stderr: "", timedOut: false });
}

describe("FFProbeBuilder", () => {
	test("reads a format probe", async () => {
		const builder = new FFProbeBuilder(
			probeAnswering(JSON.stringify({ format: { duration: "12.5" }, streams: [{ codec_type: "video" }] })),
		);

		const result = await builder.execute("/media/format.mkv");

		expect(result.format.duration).toBe("12.5");
		expect(result.streams).toHaveLength(1);
	});

	test("reads a packet listing, which carries no streams or format", async () => {
		// A packet listing is the shape ffprobe answers `-show_entries
		// packet=…` with. The format probe's shape check rejects it, so the
		// keyframe probe never got a result and every seek fell back to the
		// requested offset.
		const builder = new FFProbeBuilder(
			probeAnswering(
				JSON.stringify({
					packets: [
						{ pts_time: "12.000000", flags: "K__" },
						{ pts_time: "12.042000", flags: "___" },
					],
				}),
			),
		);

		const packets = await builder.executePackets("/media/packets.mkv");

		expect(packets).toEqual([
			{ pts_time: "12.000000", flags: "K__" },
			{ pts_time: "12.042000", flags: "___" },
		]);
	});

	test("keeps a packet listing and a format probe apart", async () => {
		// The same arguments can be read either way; the cached result must not
		// be handed to the other reader.
		const builder = new FFProbeBuilder(
			probeAnswering(JSON.stringify({ format: { duration: "12.5" }, streams: [], packets: [{ pts_time: "1.000000", flags: "K__" }] })),
		);

		const result = await builder.execute("/media/both.mkv");
		const packets = await builder.executePackets("/media/both.mkv");

		expect(result.format.duration).toBe("12.5");
		expect(packets).toEqual([{ pts_time: "1.000000", flags: "K__" }]);
	});

	test("refuses a packet listing that is not packet-shaped", async () => {
		const builder = new FFProbeBuilder(probeAnswering(JSON.stringify({ packets: [{ pts_time: 12 }] })));

		await expect(builder.executePackets("/media/bad-packets.mkv")).rejects.toMatchObject({
			category: "internal",
			code: "ffprobe_invalid_output",
		});
	});

	test("refuses a format probe that is not format-shaped", async () => {
		const builder = new FFProbeBuilder(probeAnswering(JSON.stringify({ packets: [] })));

		await expect(builder.execute("/media/bad-format.mkv")).rejects.toMatchObject({
			category: "internal",
			code: "ffprobe_invalid_output",
		});
	});
});

describe("ffprobe cache budget", () => {
	test("charges streams, chapters and packets to the cached probe", () => {
		expect(weighFFProbeResult({ format: {}, streams: [] })).toBe(512);
		expect(weighFFProbeResult({ format: {}, streams: [{}, {}] })).toBe(512 + 2 * 48 * 96);
		expect(weighFFProbeResult({ packets: [{ pts_time: "1", flags: "K__" }] })).toBe(512 + 4 * 96);
	});

	test("evicts the oldest probe once the byte budget is spent and keeps the newest one", () => {
		const cache = createFFProbeCache({ maxWeight: 1000, maxSize: -1 });
		const second = { format: { duration: "20" }, streams: [{ codec_type: "video" }] };
		cache.set("first", { format: { duration: "10" }, streams: [{ codec_type: "video" }] });
		cache.set("second", second);

		expect(cache.get("first")).toBeNull();
		expect(cache.get("second")).toEqual(second);
		cache.destroy();
	});

	test("sizes the byte budget from installed RAM", () => {
		const budgets = (gib: number) => ffprobeCacheBudgets(new SystemResourcesService({ totalMemoryKiB: () => gib * MIB }));

		expect(budgets(2)).toEqual({ maxWeight: 16 * MIB, maxSize: 250 });
		expect(budgets(8)).toEqual({ maxWeight: 64 * MIB, maxSize: 800 });
		expect(budgets(32)).toEqual({ maxWeight: 96 * MIB, maxSize: 2000 });
	});

	test("expires a cached probe after one hour", () => {
		const now = new Date("2026-01-01T00:00:00.000Z").getTime();
		setSystemTime(new Date(now));
		const cache = createFFProbeCache();
		cache.set("probe", { format: { duration: "1" }, streams: [] });

		setSystemTime(new Date(now + 60 * 60_000 + 1));

		expect(cache.get("probe")).toBeNull();
		cache.destroy();
	});
});
