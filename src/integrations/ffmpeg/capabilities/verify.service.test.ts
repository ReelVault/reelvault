import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";

import { systemResourcesService } from "@/config/system-resources.service";
import { systemSettingsStore } from "@/config/system-settings.store";
import { delay } from "@/utils/async/cancellation.utils";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import type { DetectedHwaccel } from "./hwaccel.utils";
import { verifyHwaccelCandidates } from "./verify.service";

// The test encode is the one place where the host's ffmpeg build decides the
// outcome: a build without NVENC fails the encode even on a machine that has
// the GPU. The probe is therefore replaced, so the expectations hold on every
// build and every machine. Per-call plans override the shared exit code;
// a plan delay honors the caller's abort signal like the real spawn does.
type ProbeKind = "encode" | "decode-generate" | "decode";

interface ProbeCall {
	args: string[];
	timeoutMs: number | undefined;
	kind: ProbeKind;
	encoder: string;
	signal: AbortSignal | undefined;
}

interface ProbePlan {
	exitCode?: number;
	delayMs?: number;
	error?: Error;
}

const probeCalls: ProbeCall[] = [];
const probePlans = new Map<string, ProbePlan>();
let probeExitCode = 0;

/** The decode probe generates from testsrc2 and decodes with hwaccel flags; anything else is the candidate's test encode. */
function classifyProbe(args: string[]): { kind: ProbeKind; encoder: string } {
	if (args.some((arg) => arg.startsWith("testsrc2"))) return { kind: "decode-generate", encoder: "libx264" };
	if (args.includes("-hwaccel")) return { kind: "decode", encoder: "" };
	const encoderIndex = args.indexOf("-c:v");

	return { kind: "encode", encoder: encoderIndex === -1 ? "" : (args[encoderIndex + 1] ?? "") };
}

mockModuleWithRealExports("@/integrations/ffmpeg/capabilities/probe.utils", {
	runFfmpegDiagnostic: async (args: string[], timeoutMs?: number, options?: { signal?: AbortSignal | undefined }) => {
		const { kind, encoder } = classifyProbe(args);
		probeCalls.push({ args, timeoutMs, kind, encoder, signal: options?.signal });
		const plan = probePlans.get(kind === "encode" ? encoder : kind);
		if (plan?.error) throw plan.error;
		if (plan?.delayMs) await delay(plan.delayMs, options?.signal);
		const exitCode = plan?.exitCode ?? probeExitCode;
		return { exitCode, stdout: "", stderr: exitCode === 0 ? "" : "no such device" };
	},
});

const SOFTWARE: DetectedHwaccel = { type: "none", device: null, h264Encoder: "libx264", hevcEncoder: "libx265" };
const NVENC: DetectedHwaccel = { type: "nvenc", device: null, h264Encoder: "h264_nvenc", hevcEncoder: "hevc_nvenc" };
const QSV: DetectedHwaccel = { type: "qsv", device: null, h264Encoder: "h264_qsv", hevcEncoder: "hevc_qsv" };
const VAAPI: DetectedHwaccel = { type: "vaapi", device: null, h264Encoder: "h264_vaapi", hevcEncoder: "hevc_vaapi" };

const activeStubs: MethodStub[] = [];

beforeEach(() => {
	probeCalls.length = 0;
	probePlans.clear();
	probeExitCode = 0;
	systemSettingsStore.clearRuntimeValues();
	// The wave width reads host capacity; pin it so wave behavior is the same
	// on every machine.
	activeStubs.push(stubMethod(systemResourcesService, "getHeavySubprocessConcurrency", () => 2));
});

afterEach(() => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.clearRuntimeValues();
});

afterAll(() => {
	restoreModuleMocks();
});

describe("verifyHwaccelCandidates", () => {
	it("returns the software encoder when there is no candidate", async () => {
		const result = await verifyHwaccelCandidates([]);

		expect(result.detected).toEqual(SOFTWARE);
		expect(result.verification).toBeNull();
		expect(probeCalls).toHaveLength(0);
	});

	it("accepts the software candidate without running a test encode", async () => {
		const result = await verifyHwaccelCandidates([SOFTWARE]);

		expect(result.detected).toEqual(SOFTWARE);
		expect(result.verification).toBeNull();
		expect(probeCalls).toHaveLength(0);
	});

	it("keeps the candidate whose test encode succeeded", async () => {
		const result = await verifyHwaccelCandidates([NVENC]);

		expect(result.detected.type).toBe("nvenc");
		expect(result.detected.h264Encoder).toBe("h264_nvenc");
		expect(result.verification).toEqual({ encoder: "h264_nvenc", ok: true, code: null, detail: null });
	});

	it("falls back to software when every candidate fails the test encode", async () => {
		probeExitCode = 1;

		const result = await verifyHwaccelCandidates([NVENC]);

		expect(result.detected).toEqual(SOFTWARE);
		expect(result.verification?.ok).toBe(false);
		expect(result.verification?.code).toBe("ffmpeg.hwaccel.verify_failed");
		expect(result.verification?.detail).toBe("no such device");
	});

	it("reports the first candidate of the preference order when every test encode fails", async () => {
		probeExitCode = 1;
		const result = await verifyHwaccelCandidates([NVENC, VAAPI]);

		expect(result.detected).toEqual(SOFTWARE);
		expect(result.verification?.encoder).toBe("h264_nvenc");
	});

	// The probe runs before the port binds, so a driver that hangs must not keep
	// the server from starting.
	it("gives the hardware test encode a short fixed budget", async () => {
		await verifyHwaccelCandidates([NVENC]);

		expect(probeCalls[0]?.timeoutMs).toBe(5_000);
	});

	it("encodes two frames with the candidate's own encoder", async () => {
		await verifyHwaccelCandidates([VAAPI]);

		const args = probeCalls[0]?.args ?? [];
		expect(args).toContain("h264_vaapi");
		expect(args).toContain("-frames:v");
		expect(args[args.indexOf("-frames:v") + 1]).toBe("2");
	});
});

describe("verifyHwaccelCandidates candidate selection", () => {
	it("keeps the middle candidate when only its test encode passes", async () => {
		probePlans.set("h264_nvenc", { exitCode: 1 });
		probePlans.set("h264_qsv", { exitCode: 0 });
		probePlans.set("h264_vaapi", { exitCode: 1 });

		const result = await verifyHwaccelCandidates([NVENC, QSV, VAAPI]);

		expect(result.detected.type).toBe("qsv");
		expect(result.verification).toEqual({ encoder: "h264_qsv", ok: true, code: null, detail: null });
	});

	it("keeps the last candidate when only its test encode passes", async () => {
		probePlans.set("h264_nvenc", { exitCode: 1 });
		probePlans.set("h264_qsv", { exitCode: 1 });
		probePlans.set("h264_vaapi", { exitCode: 0 });

		const result = await verifyHwaccelCandidates([NVENC, QSV, VAAPI]);

		expect(result.detected.type).toBe("vaapi");
		expect(result.verification).toEqual({ encoder: "h264_vaapi", ok: true, code: null, detail: null });
	});

	it("never starts candidates beyond the passing wave", async () => {
		probePlans.set("h264_nvenc", { exitCode: 0, delayMs: 10 });
		probePlans.set("h264_qsv", { exitCode: 1, delayMs: 3_000 });
		probePlans.set("h264_vaapi", { exitCode: 0 });

		const result = await verifyHwaccelCandidates([NVENC, QSV, VAAPI]);

		expect(result.detected.type).toBe("nvenc");
		expect(probeCalls.filter((call) => call.kind === "encode").map((call) => call.encoder)).toEqual(["h264_nvenc", "h264_qsv"]);
	});

	it("aborts the lower-preference encode still running when the preferred one passes", async () => {
		probePlans.set("h264_nvenc", { exitCode: 0, delayMs: 10 });
		probePlans.set("h264_vaapi", { exitCode: 1, delayMs: 3_000 });

		const result = await verifyHwaccelCandidates([NVENC, VAAPI]);

		expect(result.detected.type).toBe("nvenc");
		expect(result.verification).toEqual({ encoder: "h264_nvenc", ok: true, code: null, detail: null });
		expect(probeCalls.find((call) => call.encoder === "h264_nvenc")?.signal?.aborted).toBe(false);
		expect(probeCalls.find((call) => call.encoder === "h264_vaapi")?.signal?.aborted).toBe(true);
	});
});

describe("verifyHwaccelCandidates when a test encode throws", () => {
	it("propagates the error when a candidate's test encode throws instead of falling back to software", async () => {
		const spawnError = new Error("spawn harness blew up");
		probePlans.set("h264_nvenc", { error: spawnError });

		await expect(verifyHwaccelCandidates([NVENC])).rejects.toBe(spawnError);
	});

	it("propagates a wave-mate's throw even when the preferred encode passes", async () => {
		const spawnError = new Error("spawn harness blew up");
		probePlans.set("h264_nvenc", { exitCode: 0, delayMs: 10 });
		probePlans.set("h264_vaapi", { error: spawnError });

		await expect(verifyHwaccelCandidates([NVENC, VAAPI])).rejects.toBe(spawnError);
	});
});

describe("verifyHwaccelCandidates boot decode verification", () => {
	it("keeps the accelerator when its decoder test passes", async () => {
		const result = await verifyHwaccelCandidates([NVENC]);

		expect(result.detected.type).toBe("nvenc");
		expect(probeCalls.filter((call) => call.kind === "decode")).toHaveLength(1);
	});

	it("falls back to software when the accelerator encodes but cannot decode", async () => {
		probePlans.set("decode", { exitCode: 1 });

		const result = await verifyHwaccelCandidates([NVENC]);

		expect(result.detected).toEqual(SOFTWARE);
		expect(result.verification?.ok).toBe(false);
		expect(result.verification?.code).toBe("ffmpeg.hwaccel.verify_failed");
		expect(result.verification?.detail).toBe("no such device");
	});

	it("falls back to software when the decoder probe throws instead of keeping the accelerator", async () => {
		probePlans.set("decode", { error: new Error("spawn failed") });

		const result = await verifyHwaccelCandidates([NVENC]);

		expect(result.detected).toEqual(SOFTWARE);
		expect(result.verification?.code).toBe("ffmpeg.hwaccel.verify_failed");
		expect(result.verification?.detail).toBe("spawn failed");
	});

	it("does not run the decoder test when every encoder fails", async () => {
		probeExitCode = 1;

		await verifyHwaccelCandidates([NVENC]);

		expect(probeCalls.filter((call) => call.kind !== "encode")).toHaveLength(0);
	});

	it("gives the boot decoder test the fixed short budget", async () => {
		await verifyHwaccelCandidates([NVENC]);

		const decodeTimeouts = probeCalls.filter((call) => call.kind !== "encode").map((call) => call.timeoutMs);
		expect(decodeTimeouts).toEqual([5_000, 5_000]);
	});

	it("decodes through the candidate's own accelerator", async () => {
		await verifyHwaccelCandidates([VAAPI]);

		const decode = probeCalls.find((call) => call.kind === "decode");
		expect(decode?.args).toContain("vaapi");
	});
});
