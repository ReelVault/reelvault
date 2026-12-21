import { afterAll, afterEach, describe, expect, it, mock, spyOn } from "bun:test";

import { MIB } from "@/utils/bytes/bytes.utils";
import { fileVersionSignature } from "@/utils/filesystem/file.utils";

import { budgetsFromMemory } from "../../../tests/helpers/budgets.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { FFProbeBuilder } from "./ffprobe.builder";
import {
	createKeyframeCache,
	findKeyframeBefore,
	keyframeCacheBudgets,
	pickLastKeyframePackets,
	weighKeyframePackets,
} from "./ffprobe.keyframe-probe";
import { ffProbeService } from "./ffprobe.service";

let signatureStats = 0;
const realFileVersionSignature = fileVersionSignature;
mockModuleWithRealExports("@/utils/filesystem/file.utils", {
	fileVersionSignature: async (path: string) => {
		signatureStats++;
		return await realFileVersionSignature(path);
	},
});

afterEach(() => {
	mock.restore();
	signatureStats = 0;
});

afterAll(() => {
	restoreModuleMocks();
});

const packet = (pts: string, flags: string) => ({ pts_time: pts, flags });

/**
 * A stand-in for the ffprobe process, which is the only thing replaced. Like the
 * real binary it answers with the packets inside the `-read_intervals` window;
 * the real interval end is exclusive, so a packet exactly at the end is dropped.
 */
function probeOf(packets: Array<{ pts_time: string; flags: string }>): FFProbeBuilder {
	return new FFProbeBuilder(({ cmd }) => {
		const [from = 0, to = Number.POSITIVE_INFINITY] = (cmd[cmd.indexOf("-read_intervals") + 1] ?? "").split("%").map(Number);
		const inWindow = packets.filter((entry) => Number(entry.pts_time) >= from && Number(entry.pts_time) < to);

		return Promise.resolve({ exitCode: 0, stdout: JSON.stringify({ packets: inWindow }), stderr: "", timedOut: false });
	});
}

/** Serves a fresh probe for every `create()` call, as the service does: a builder collects the arguments of one probe only. */
function serveProbe(packets: Array<{ pts_time: string; flags: string }>): void {
	spyOn(ffProbeService, "create").mockImplementation(() => probeOf(packets));
}

describe("pickLastKeyframePackets", () => {
	it("returns the last keyframe at or before the limit", () => {
		const packets = [packet("10.5", "K__"), packet("10.54", "__"), packet("12.1", "K__"), packet("12.14", "__"), packet("14.9", "K__")];

		expect(pickLastKeyframePackets(packets, 15)).toBe(14.9);
	});

	it("ignores keyframes beyond the limit (float tolerance)", () => {
		const packets = [packet("10.5", "K__"), packet("15.01", "K__")];

		expect(pickLastKeyframePackets(packets, 15)).toBe(10.5);
	});

	it("ignores packets without a keyframe flag or unparsable pts", () => {
		const packets = [packet("N/A", "K__"), packet("3.2", "K_"), packet("4.0", "__")];

		expect(pickLastKeyframePackets(packets, 10)).toBe(3.2);
	});

	it("returns null when no keyframe is found", () => {
		expect(pickLastKeyframePackets([packet("5", "__")], 10)).toBeNull();
		expect(pickLastKeyframePackets([], 10)).toBeNull();
	});

	it("returns the later packet's timestamp when keyframe timestamps go backwards", () => {
		const packets = [packet("99", "K__"), packet("90", "K__")];

		expect(pickLastKeyframePackets(packets, 100)).toBe(90);
	});

	it("returns the shared timestamp when two keyframes carry equal timestamps", () => {
		const packets = [packet("95.000000", "K__"), packet("95.000000", "K__"), packet("95.000000", "___")];

		expect(pickLastKeyframePackets(packets, 100)).toBe(95);
	});

	it("returns null when the only keyframe lies before the earliest bound", () => {
		expect(pickLastKeyframePackets([packet("84.998", "K__")], 100, 85)).toBeNull();
	});

	it("keeps a keyframe at the tolerated edge of the earliest bound", () => {
		expect(pickLastKeyframePackets([packet("84.999", "K__")], 100, 85)).toBe(84.999);
		expect(pickLastKeyframePackets([packet("85.000000", "K__")], 100, 85)).toBe(85);
	});
});

describe("findKeyframeBefore", () => {
	it("finds the last keyframe at or before the target", async () => {
		serveProbe([packet("98.000000", "K__"), packet("98.042000", "___"), packet("100.000000", "K__")]);

		expect(await findKeyframeBefore("/media/last-keyframe.mkv", 99.5)).toBe(98);
		expect(await findKeyframeBefore("/media/last-keyframe.mkv", 100)).toBe(100);
	});

	it("does not look more than 15 seconds before the target", async () => {
		serveProbe([packet("84.2", "K__")]);

		expect(await findKeyframeBefore("/media/window-outside.mkv", 99.5)).toBeNull();
	});

	it("finds a keyframe inside the 15 second look-back before the target", async () => {
		serveProbe([packet("84.6", "K__")]);

		expect(await findKeyframeBefore("/media/window-inside.mkv", 99.5)).toBe(84.6);
	});

	it("reports no keyframe when the window holds none", async () => {
		serveProbe([packet("98.042000", "___")]);

		expect(await findKeyframeBefore("/media/no-keyframe.mkv", 99.5)).toBeNull();
	});

	it("reports no keyframe when every keyframe in the window lies after the target", async () => {
		serveProbe([packet("101.5", "K__")]);

		expect(await findKeyframeBefore("/media/only-after.mkv", 100)).toBeNull();
	});

	it("reports no keyframe when the probe returns no packets", async () => {
		serveProbe([]);

		expect(await findKeyframeBefore("/media/empty-window.mkv", 100)).toBeNull();
	});

	it("returns the last keyframe in probe order when packet timestamps go backwards", async () => {
		serveProbe([packet("99", "K__"), packet("90", "K__")]);

		expect(await findKeyframeBefore("/media/backwards.mkv", 100)).toBe(90);
	});

	it("finds a keyframe at the tolerated edge of the 15 second look-back", async () => {
		serveProbe([packet("84.999", "K__")]);

		expect(await findKeyframeBefore("/media/window-edge.mkv", 100)).toBe(84.999);
	});

	it("ignores a keyframe just beyond the tolerated edge of the 15 second look-back", async () => {
		serveProbe([packet("84.998", "K__")]);

		expect(await findKeyframeBefore("/media/window-beyond-edge.mkv", 100)).toBeNull();
	});

	it("reuses one probe across a 60 second bucket while keeping each target exact", async () => {
		const create = spyOn(ffProbeService, "create").mockImplementation(() =>
			probeOf([packet("98.0", "K__"), packet("101.5", "K__"), packet("115.0", "K__")]),
		);

		// All targets fall in the (60, 120] bucket, but each must receive only
		// the last keyframe at or before itself within its own look-back.
		expect(await findKeyframeBefore("/media/wide-bucket.mkv", 100.1)).toBe(98);
		expect(await findKeyframeBefore("/media/wide-bucket.mkv", 103.8)).toBe(101.5);
		expect(await findKeyframeBefore("/media/wide-bucket.mkv", 119.9)).toBe(115);
		expect(create).toHaveBeenCalledTimes(1);
	});

	it("retries a failed probe instead of remembering it as having no keyframe", async () => {
		const failingProbe = new FFProbeBuilder(() =>
			Promise.resolve({ exitCode: 1, stdout: "", stderr: "Invalid data found", timedOut: false }),
		);
		spyOn(ffProbeService, "create")
			.mockImplementationOnce(() => failingProbe)
			.mockImplementation(() => probeOf([packet("98.0", "K__")]));

		expect(await findKeyframeBefore("/media/retry.mkv", 100)).toBeNull();
		expect(await findKeyframeBefore("/media/retry.mkv", 100)).toBe(98);
	});

	it("stats the file once for a keyframe probe, on the miss and on the cache hit", async () => {
		const create = spyOn(ffProbeService, "create").mockImplementation(() => probeOf([packet("98.000000", "K__")]));

		expect(await findKeyframeBefore("/media/one-stat-keyframe.mkv", 100)).toBe(98);
		expect(signatureStats).toBe(1);
		expect(await findKeyframeBefore("/media/one-stat-keyframe.mkv", 100)).toBe(98);
		expect(signatureStats).toBe(2);
		expect(create).toHaveBeenCalledTimes(1);
	});

	it("spawns no probe for a target at the start of the file", async () => {
		const create = spyOn(ffProbeService, "create");

		expect(await findKeyframeBefore("/media/start-of-file.mkv", 0)).toBeNull();
		expect(create).not.toHaveBeenCalled();
	});
});

describe("findKeyframeBefore bucket window", () => {
	it("reports no keyframe for a target before the bucket's first keyframe while a later target in the bucket uses it", async () => {
		const create = spyOn(ffProbeService, "create").mockImplementation(() => probeOf([packet("98.0", "K__"), packet("115.0", "K__")]));

		expect(await findKeyframeBefore("/media/before-first-in-bucket.mkv", 61)).toBeNull();
		expect(await findKeyframeBefore("/media/before-first-in-bucket.mkv", 119.9)).toBe(115);
		expect(create).toHaveBeenCalledTimes(1);
	});

	it("starts a new probe just after a 60 second bucket edge", async () => {
		const create = spyOn(ffProbeService, "create").mockImplementation(() =>
			probeOf([packet("105.0", "K__"), packet("119.9", "K__"), packet("120.0", "K__")]),
		);

		// 119.9 and exactly 120 share the (60, 120] bucket; 120.1 is the first
		// target of the next bucket and probes again, but still picks 120. The
		// exact-120 pick also pins the window guard: ffprobe drops a packet
		// exactly at the interval end.
		expect(await findKeyframeBefore("/media/bucket-edge.mkv", 119.9)).toBe(119.9);
		expect(await findKeyframeBefore("/media/bucket-edge.mkv", 120)).toBe(120);
		expect(await findKeyframeBefore("/media/bucket-edge.mkv", 120.1)).toBe(120);
		expect(create).toHaveBeenCalledTimes(2);
	});

	it("does not serve a sparse keyframe outside the look-back from the widened bucket window", async () => {
		const create = spyOn(ffProbeService, "create").mockImplementation(() => probeOf([packet("60.0", "K__"), packet("90.0", "___")]));

		// The cached window for the (60, 120] bucket starts at 44 s and holds
		// the 60 s keyframe, but a target at 119 s may only look back to 104 s.
		expect(await findKeyframeBefore("/media/sparse-gop.mkv", 74.9)).toBe(60);
		expect(await findKeyframeBefore("/media/sparse-gop.mkv", 119)).toBeNull();
		expect(create).toHaveBeenCalledTimes(1);
	});
});

describe("keyframe cache budget", () => {
	it("charges each packet and the bucket overhead", () => {
		expect(weighKeyframePackets([packet("1.0", "K__")])).toBe(512 + 160);
		expect(weighKeyframePackets([])).toBe(512);
	});

	it("evicts the oldest packet list once the byte budget is spent and keeps the newest one", () => {
		const cache = createKeyframeCache({ maxWeight: 1000, maxSize: -1 });
		const packets = (count: number) => Array.from({ length: count }, () => packet("1.000000", "K__"));
		const second = packets(2);
		cache.set("first", packets(5));
		cache.set("second", second);

		expect(cache.get("first")).toBeNull();
		expect(cache.get("second")).toEqual(second);
		cache.destroy();
	});

	it("sizes the byte budget from installed RAM", () => {
		expect(budgetsFromMemory(keyframeCacheBudgets, [1, 2, 8, 32])).toEqual([
			{ maxWeight: 4 * MIB, maxSize: 75 },
			{ maxWeight: 8 * MIB, maxSize: 150 },
			{ maxWeight: 32 * MIB, maxSize: 240 },
			{ maxWeight: 128 * MIB, maxSize: 600 },
		]);
	});
});
