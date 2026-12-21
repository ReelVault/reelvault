import { afterAll, afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { systemResourcesService } from "@/config/system-resources.service";
import { assertFFMpegAvailable } from "@/integrations/ffmpeg/ffmpeg.environment";
import { MIB } from "@/utils/bytes/bytes.utils";
import { fileVersionSignature } from "@/utils/filesystem/file.utils";

import { budgetsFromMemory } from "../../../tests/helpers/budgets.helper";
import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { createFFProbeCache, FFProbeBuilder, ffprobeCacheBudgets, weighFFProbeResult } from "./ffprobe.builder";

const activeStubs: MethodStub[] = [];

let signatureStats = 0;
const realFileVersionSignature = fileVersionSignature;
mockModuleWithRealExports("@/utils/filesystem/file.utils", {
	fileVersionSignature: async (path: string) => {
		signatureStats++;
		return await realFileVersionSignature(path);
	},
});

afterEach(() => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	setSystemTime();
	signatureStats = 0;
});

afterAll(() => {
	restoreModuleMocks();
});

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

	test("probes a media file whose relative path begins with a dash", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-dash-probe-test-"));
		const originalCwd = process.cwd();

		try {
			const generated = Bun.spawn(
				[
					assertFFMpegAvailable(),
					"-y",
					"-v",
					"error",
					"-f",
					"lavfi",
					"-i",
					"testsrc=d=1:s=64x64:r=25",
					"-frames:v",
					"25",
					"-c:v",
					"mpeg4",
					join(directory, "-evil.mp4"),
				],
				{ stdout: "ignore", stderr: "pipe" },
			);
			expect(await generated.exited).toBe(0);

			process.chdir(directory);
			const result = await new FFProbeBuilder().showStreams().showFormat().execute("-evil.mp4");

			expect(result.streams).toHaveLength(1);
			expect(result.streams[0]).toMatchObject({ codec_name: "mpeg4", codec_type: "video", width: 64, height: 64 });
			expect(result.format.duration).toBe("1.000000");
		} finally {
			process.chdir(originalCwd);
			await rm(directory, { recursive: true, force: true });
		}
	});
});

describe("FFProbeBuilder input protocols", () => {
	test("admits only file and crypto protocols for the probed path", async () => {
		let spawnedCommand: string[] = [];
		const builder = new FFProbeBuilder((options) => {
			spawnedCommand = options.cmd;

			return Promise.resolve({
				exitCode: 0,
				stdout: JSON.stringify({ format: { duration: "12.5" }, streams: [] }),
				stderr: "",
				timedOut: false,
			});
		});

		await builder.execute("/media/movie.mkv");

		expect(spawnedCommand.slice(1)).toEqual(["-v", "error", "-of", "json", "-protocol_whitelist", "file,crypto", "--", "/media/movie.mkv"]);
	});
});

describe("FFProbeBuilder packet signature", () => {
	test("serves a packet probe from a supplied signature without statting the file again", async () => {
		// The signature is the cache-key component: the same supplied signature
		// serves the cached probe, a different one probes again — with no stat
		// of its own in either case.
		let spawns = 0;
		let pts = "12.000000";
		const spawn = () => {
			spawns++;
			return Promise.resolve({
				exitCode: 0,
				stdout: JSON.stringify({ packets: [{ pts_time: pts, flags: "K__" }] }),
				stderr: "",
				timedOut: false,
			});
		};
		const showPackets = () => new FFProbeBuilder(spawn).addArg("-show_entries", "packet=pts_time,flags");

		const first = await showPackets().executePackets("/media/supplied-signature.mkv", undefined, "999:111");
		pts = "13.000000";
		const cached = await showPackets().executePackets("/media/supplied-signature.mkv", undefined, "999:111");
		const changed = await showPackets().executePackets("/media/supplied-signature.mkv", undefined, "999:222");

		expect(first).toEqual([{ pts_time: "12.000000", flags: "K__" }]);
		expect(cached).toEqual([{ pts_time: "12.000000", flags: "K__" }]);
		expect(changed).toEqual([{ pts_time: "13.000000", flags: "K__" }]);
		expect(spawns).toBe(2);
		expect(signatureStats).toBe(0);
	});

	test("stats once for a packet probe when no signature is supplied", async () => {
		const builder = new FFProbeBuilder(probeAnswering(JSON.stringify({ packets: [{ pts_time: "12.000000", flags: "K__" }] })));

		const packets = await builder.executePackets("/media/default-signature.mkv");

		expect(packets).toEqual([{ pts_time: "12.000000", flags: "K__" }]);
		expect(signatureStats).toBe(1);
	});
});

describe("FFProbeBuilder cancellation", () => {
	test("aborting the only waiter stops the probe and frees its slot for the next probe", async () => {
		activeStubs.push(stubMethod(systemResourcesService, "getFfprobeConcurrency", () => 1));

		let markEntered: () => void = () => undefined;
		const entered = new Promise<void>((resolve) => {
			markEntered = resolve;
		});
		const builder = new FFProbeBuilder(async (options) => {
			if (!options.cmd.some((arg) => arg.endsWith("abort-hang.mkv")))
				return { exitCode: 0, stdout: JSON.stringify({ format: { duration: "7" }, streams: [] }), stderr: "", timedOut: false };

			markEntered();

			return await new Promise<never>((_resolve, reject) => {
				options.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
			});
		});
		const controller = new AbortController();
		const reason = new Error("caller went away");
		const pending = builder.execute("/media/abort-hang.mkv", controller.signal);

		// awaits: sequential — the abort lands only once the probe process is running
		await entered;
		controller.abort(reason);

		await expect(pending).rejects.toBe(reason);

		const result = await builder.execute("/media/abort-next.mkv");

		expect(result.format.duration).toBe("7");
	});

	test("one waiter aborting a shared probe leaves the other waiter with the probe result", async () => {
		activeStubs.push(stubMethod(systemResourcesService, "getFfprobeConcurrency", () => 1));

		let markEntered: () => void = () => undefined;
		const entered = new Promise<void>((resolve) => {
			markEntered = resolve;
		});
		let openGate: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			openGate = resolve;
		});
		const builder = new FFProbeBuilder(async (options) => {
			markEntered();

			await Promise.race([
				gate,
				new Promise<never>((_resolve, reject) => {
					options.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
				}),
			]);

			return {
				exitCode: 0,
				stdout: JSON.stringify({ format: { duration: "9" }, streams: [{ codec_type: "video" }] }),
				stderr: "",
				timedOut: false,
			};
		});
		const first = new AbortController();
		const second = new AbortController();
		// The shared probe's second waiter has joined once it registers its abort listener;
		// forwarding that registration is the synchronization point for the abort below.
		let markJoined: () => void = () => undefined;
		const joined = new Promise<void>((resolve) => {
			markJoined = resolve;
		});
		const secondSignal = second.signal;
		const addAbortListener = secondSignal.addEventListener.bind(secondSignal);
		secondSignal.addEventListener = (type: string, listener: EventListener, options?: boolean | AddEventListenerOptions) => {
			if (type === "abort") markJoined();
			addAbortListener(type, listener, options);
		};
		const reason = new Error("first caller went away");
		const firstPending = builder.execute("/media/shared-probe.mkv", first.signal);
		const secondPending = builder.execute("/media/shared-probe.mkv", secondSignal);

		// awaits: sequential — the abort lands only once the shared probe is running with both waiters joined
		await entered;
		await joined;
		first.abort(reason);

		await expect(firstPending).rejects.toBe(reason);
		openGate();

		await expect(secondPending).resolves.toMatchObject({ format: { duration: "9" } });
	});
});

describe("FFProbeBuilder aborted predecessor", () => {
	test("a waiter arriving while the aborted predecessor probe settles probes afresh instead of inheriting its rejection", async () => {
		activeStubs.push(stubMethod(systemResourcesService, "getFfprobeConcurrency", () => 1));

		let spawns = 0;
		let markEntered: () => void = () => undefined;
		const entered = new Promise<void>((resolve) => {
			markEntered = resolve;
		});
		let openSettleGate: () => void = () => undefined;
		const settleGate = new Promise<void>((resolve) => {
			openSettleGate = resolve;
		});
		const builder = new FFProbeBuilder(async (options) => {
			spawns++;
			if (spawns > 1)
				return { exitCode: 0, stdout: JSON.stringify({ format: { duration: "9" }, streams: [] }), stderr: "", timedOut: false };

			markEntered();
			await settleGate;

			throw options.signal?.reason ?? new Error("probe aborted");
		});
		const first = new AbortController();
		const reason = new Error("first caller went away");
		const firstPending = builder.execute("/media/aborted-predecessor.mkv", first.signal);
		firstPending.catch(() => undefined);

		await entered;
		first.abort(reason);

		const second = new AbortController();
		// The second waiter has joined once it registers its abort listener;
		// forwarding that registration is the synchronization point for opening
		// the settle gate below.
		let markJoined: () => void = () => undefined;
		const joined = new Promise<void>((resolve) => {
			markJoined = resolve;
		});
		const secondSignal = second.signal;
		const addAbortListener = secondSignal.addEventListener.bind(secondSignal);
		secondSignal.addEventListener = (type: string, listener: EventListener, options?: boolean | AddEventListenerOptions) => {
			if (type === "abort") markJoined();
			addAbortListener(type, listener, options);
		};
		const secondPending = builder.execute("/media/aborted-predecessor.mkv", secondSignal);

		await joined;
		openSettleGate();

		await expect(firstPending).rejects.toBe(reason);
		await expect(secondPending).resolves.toMatchObject({ format: { duration: "9" } });
		expect(spawns).toBe(2);
	});
});

describe("FFProbeBuilder priority lane", () => {
	test("runs a packet probe ahead of a queued format probe", async () => {
		activeStubs.push(stubMethod(systemResourcesService, "getFfprobeConcurrency", () => 1));

		const started: string[] = [];
		let markEntered: () => void = () => undefined;
		const entered = new Promise<void>((resolve) => {
			markEntered = resolve;
		});
		let openGate: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			openGate = resolve;
		});
		const builder = new FFProbeBuilder(async (options) => {
			const filePath = options.cmd.at(-1) ?? "";
			started.push(filePath);
			if (filePath.endsWith("priority-seek.mkv"))
				return { exitCode: 0, stdout: JSON.stringify({ packets: [{ pts_time: "3.000000", flags: "K__" }] }), stderr: "", timedOut: false };

			if (filePath.endsWith("priority-running.mkv")) {
				markEntered();
				await gate;
			}

			return { exitCode: 0, stdout: JSON.stringify({ format: { duration: "5" }, streams: [] }), stderr: "", timedOut: false };
		});

		// Each call joins its probe waiters before the loader queues on the
		// semaphore; those abort-listener registrations are the synchronization
		// points proving both probes are queued before the gate opens.
		const joinedSignals: Array<{ markJoined: () => void; joined: Promise<void> }> = [];
		function joinedSignal() {
			let markJoined: () => void = () => undefined;
			const joined = new Promise<void>((resolve) => {
				markJoined = resolve;
			});
			joinedSignals.push({ markJoined, joined });
			const controller = new AbortController();
			const { signal } = controller;
			const addAbortListener = signal.addEventListener.bind(signal);
			signal.addEventListener = (type: string, listener: EventListener, options?: boolean | AddEventListenerOptions) => {
				if (type === "abort") markJoined();
				addAbortListener(type, listener, options);
			};

			return signal;
		}

		const running = builder.execute("/media/priority-running.mkv");
		const queuedBulk = builder.execute("/media/priority-queued.mkv", joinedSignal());
		const packets = builder.executePackets("/media/priority-seek.mkv", joinedSignal());

		// awaits: sequential — the gate opens only once the running probe holds the slot and both later probes are queued
		await entered;
		await joinedSignals[0]?.joined;
		await joinedSignals[1]?.joined;

		openGate();
		const packetList = await packets;
		await Promise.all([running, queuedBulk]);

		expect(packetList).toEqual([{ pts_time: "3.000000", flags: "K__" }]);
		expect(started).toEqual(["/media/priority-running.mkv", "/media/priority-seek.mkv", "/media/priority-queued.mkv"]);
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
		expect(budgetsFromMemory(ffprobeCacheBudgets, [1, 2, 8, 32])).toEqual([
			{ maxWeight: 8 * MIB, maxSize: 125 },
			{ maxWeight: 16 * MIB, maxSize: 250 },
			{ maxWeight: 64 * MIB, maxSize: 800 },
			{ maxWeight: 96 * MIB, maxSize: 2000 },
		]);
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
