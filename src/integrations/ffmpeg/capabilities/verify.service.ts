import { join } from "node:path";

import type { ErrorCode } from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { FFMPEG_FILE_INPUT_ARGS, FFMPEG_LAVFI_INPUT_ARGS, FFMPEG_QUIET_ARGS } from "@/integrations/ffmpeg/args/ffmpeg.args";
import { errorMessage } from "@/utils/errors/domain.errors";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { withTempPath } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { type DetectedHwaccel, hardwareDecodeArgs, HWACCEL_DESCRIPTORS, SOFTWARE_HWACCEL, withDevice } from "./hwaccel.utils";
import { runFfmpegDiagnostic } from "./probe.utils";

const logger = createLogger("FfmpegCapabilities");

/** Result of the boot hardware verification: the test encode, then the decoder test of the same candidate. */
export interface HwaccelVerification {
	encoder: string;
	ok: boolean;
	/** Stable failure code (frontend-translated); `null` on success. */
	code: ErrorCode | null;
	/** Raw FFmpeg stderr tail — developer detail, never translated. */
	detail: string | null;
}

export interface DecodeTestResult {
	ok: boolean;
	code: ErrorCode | null;
	detail: string | null;
}

/**
 * Budget for the test encode that proves a hardware encoder works.
 *
 * The probe runs before the port binds, so a driver that hangs instead of
 * failing would keep the server from starting at all. The encode is two
 * 256x144 frames on the GPU — milliseconds of work — so the budget is short
 * and fixed: the CPU speed does not matter here, a hung driver does.
 */
const HW_VERIFY_TIMEOUT_MS = 5_000;

/**
 * Budget for the software step of the on-demand decode test. It runs on the
 * CPU, so it scales with the measured speed like the other CPU-bound timeouts.
 */
function decodeTestTimeoutMs() {
	return systemResourcesService.scaledTimeoutMs(15_000);
}

/**
 * Proves that a hardware encoder can actually initialize and encode frames.
 * Candidates are test-encoded in preference order, up to the heavy-subprocess
 * width at a time — on a GPU-less host a hung driver then costs one timeout
 * per wave instead of one per candidate before the port binds. The moment a
 * preferred candidate passes, lower-preference in-flight encodes are aborted
 * and later candidates are never started; their results were discarded
 * anyway. Log lines are emitted once the outcome is decided, in preference
 * order, exactly as the old all-candidates loop emitted them.
 */
export async function verifyHwaccelCandidates(
	candidates: DetectedHwaccel[],
): Promise<{ detected: DetectedHwaccel; verification: HwaccelVerification | null }> {
	if (candidates.length === 0) {
		return {
			detected: SOFTWARE_HWACCEL,
			verification: null,
		};
	}

	const immediateNone = candidates.find((candidate) => candidate.type === "none");
	if (immediateNone) {
		return { detected: immediateNone, verification: null };
	}

	const width = Math.min(systemResourcesService.getHeavySubprocessConcurrency(), candidates.length);
	const { outcomes, winnerIndex } = await probeCandidates(candidates, width);

	const explicitHwaccel = serverConfig.ffmpeg.hwaccel !== "auto";
	let firstFailure: HwaccelVerification | null = null;
	const prefixLength = winnerIndex === null ? candidates.length : winnerIndex + 1;
	for (let index = 0; index < prefixLength; index++) {
		const candidate = candidates[index];
		const outcome = outcomes[index];
		if (!candidate || outcome?.kind !== "verified") continue;

		const { verification } = outcome;
		if (verification.ok) {
			logger.info("HW encoder candidate verified successfully", {
				type: candidate.type,
				encoder: candidate.h264Encoder,
				device: candidate.device,
			});

			// The encoder passing says nothing about the decoder, and the same
			// verdict feeds the decode args of streaming and the plugin frame paths.
			// A decode-broken accelerator is dropped entirely instead of being
			// advertised as hardware for every stream.
			let decode: DecodeTestResult;
			try {
				decode = await runHwaccelDecodeTest(candidate, HW_VERIFY_TIMEOUT_MS);
			} catch (error) {
				// The decoder check is an extra safety net: a failed probe must
				// degrade to software, never keep the server from booting.
				decode = { ok: false, code: "ffmpeg.hwaccel.verify_failed", detail: errorMessage(error) };
			}
			if (decode.ok) return { detected: candidate, verification };

			logger.warn("HW decoder test failed despite a working encoder — using software", {
				type: candidate.type,
				device: candidate.device,
				code: decode.code,
				detail: decode.detail,
			});

			return {
				detected: SOFTWARE_HWACCEL,
				verification: { encoder: candidate.h264Encoder, ok: false, code: "ffmpeg.hwaccel.verify_failed", detail: decode.detail },
			};
		}

		firstFailure ??= verification;
		const failure = {
			type: candidate.type,
			encoder: candidate.h264Encoder,
			detail: verification.detail,
		};
		// In "auto" mode every encoder the FFmpeg build advertises is probed, and
		// a host without the matching GPU/driver fails most of them. That is the
		// expected path to software encoding — not a problem worth warning about.
		// Only an explicitly configured accelerator that fails is actionable.
		if (explicitHwaccel) {
			logger.warn("Configured HW candidate failed test encode", failure);
		} else {
			logger.debug("HW candidate failed test encode", failure);
		}
	}

	const attempted = candidates.map((candidate) => candidate.h264Encoder);
	if (explicitHwaccel) {
		logger.warn(`Configured HW encoder '${serverConfig.ffmpeg.hwaccel}' failed — falling back to software`, {
			attempted,
			detail: firstFailure?.detail,
		});
	} else {
		logger.info("No usable HW encoder detected — using software encoding", { attempted });
	}

	return {
		detected: SOFTWARE_HWACCEL,
		verification: firstFailure,
	};
}

/** How one candidate's test encode ended. A thrown probe is kept apart from a failed encode: it aborts verification exactly as it aborted the old parallel batch. */
type CandidateOutcome = { kind: "verified"; verification: HwaccelVerification } | { kind: "thrown"; error: unknown } | { kind: "aborted" };

type ProbeDecision = { kind: "pending" } | { kind: "winner"; index: number } | { kind: "all-failed" } | { kind: "thrown"; error: unknown };

/**
 * The next settled decision, scanned in preference order. A winner is the
 * first passing candidate whose preferred predecessors all failed — but a
 * genuine throw from any already-started candidate still wins over the
 * success, matching the old batch where one rejection discarded every
 * result. Throws are reported, never logged: the old code reached its log
 * loop only when every encode had returned a result.
 */
function evaluateProbe(outcomes: ReadonlyArray<CandidateOutcome | undefined>): ProbeDecision {
	for (let index = 0; index < outcomes.length; index++) {
		const outcome = outcomes[index];
		if (!outcome) return { kind: "pending" };

		if (outcome.kind === "thrown") return { kind: "thrown", error: outcome.error };

		if (outcome.kind === "aborted") return { kind: "pending" };

		if (outcome.verification.ok) {
			for (let later = index + 1; later < outcomes.length; later++) {
				const laterOutcome = outcomes[later];
				if (laterOutcome?.kind === "thrown") return { kind: "thrown", error: laterOutcome.error };
			}

			return { kind: "winner", index };
		}
	}

	return { kind: "all-failed" };
}

/** Aborts every in-flight encode. Their tasks record the abort as their outcome and settle on their own; the caller does not wait for them. */
function abortInFlight(controllers: ReadonlyArray<AbortController | undefined>, inFlight: ReadonlyMap<number, unknown>): void {
	for (const index of inFlight.keys()) controllers[index]?.abort();
}

/**
 * Test-encodes candidates in preference order, `width` at a time. Starts no
 * candidate past the confirmed winner and aborts lower-preference encodes
 * still running when one passes, so a success host pays for the winning
 * prefix only. All-fail hosts keep the old wave timing: every candidate is
 * still probed, `ceil(n / width)` encodes deep. The returned outcomes hold
 * the verified prefix the caller logs; entries past a winner may be missing
 * or aborted and are never read.
 */
async function probeCandidates(
	candidates: readonly DetectedHwaccel[],
	width: number,
): Promise<{ outcomes: Array<CandidateOutcome | undefined>; winnerIndex: number | null }> {
	const outcomes: Array<CandidateOutcome | undefined> = Array.from({ length: candidates.length });
	const controllers: Array<AbortController | undefined> = Array.from({ length: candidates.length });
	const inFlight = new Map<number, Promise<void>>();
	let nextToStart = 0;

	const launch = (index: number): void => {
		const candidate = candidates[index];
		if (!candidate) return;

		const controller = new AbortController();
		controllers[index] = controller;
		const task = (async () => {
			try {
				outcomes[index] = { kind: "verified", verification: await runTestEncode(candidate, controller.signal) };
			} catch (error) {
				outcomes[index] = controller.signal.aborted ? { kind: "aborted" } : { kind: "thrown", error };
			} finally {
				inFlight.delete(index);
			}
		})();
		inFlight.set(index, task);
	};

	for (;;) {
		// Evaluate before filling slots: a just-settled winner must stop new
		// starts in the same turn, not one wave later.
		const decision = evaluateProbe(outcomes);
		if (decision.kind === "thrown") {
			abortInFlight(controllers, inFlight);
			throw decision.error;
		}

		if (decision.kind === "winner") {
			abortInFlight(controllers, inFlight);
			return { outcomes, winnerIndex: decision.index };
		}

		if (decision.kind === "all-failed") return { outcomes, winnerIndex: null };

		while (nextToStart < candidates.length && inFlight.size < width) {
			launch(nextToStart);
			nextToStart++;
		}

		await Promise.race(inFlight.values());
	}
}

function buildTestEncodeArgs(hw: DetectedHwaccel): string[] {
	const deviceFlag = HWACCEL_DESCRIPTORS[hw.type].encodeDeviceFlag;
	const lavfiInput = [...FFMPEG_LAVFI_INPUT_ARGS, "-f", "lavfi", "-i", "color=c=black:s=256x144:d=0.2:r=10"];
	const deviceArgs = deviceFlag ? withDevice(deviceFlag, hw.device) : [];
	const vfArgs = hw.type === "vaapi" ? ["-vf", "format=nv12,hwupload"] : [];

	return [...FFMPEG_QUIET_ARGS, ...deviceArgs, ...lavfiInput, ...vfArgs, "-frames:v", "2", "-c:v", hw.h264Encoder, "-f", "null", "-"];
}

async function runTestEncode(hw: DetectedHwaccel, signal?: AbortSignal): Promise<HwaccelVerification> {
	const { exitCode, stderr } = await runFfmpegDiagnostic(buildTestEncodeArgs(hw), HW_VERIFY_TIMEOUT_MS, { stdout: "ignore", signal });

	return { encoder: hw.h264Encoder, ...diagnosticResult(exitCode, stderr, "ffmpeg.hwaccel.verify_failed") };
}

/** Maps one diagnostic run to a test result: exit 0 passes, anything else fails with its stderr as detail. */
function diagnosticResult(exitCode: number, stderr: string, code: ErrorCode): DecodeTestResult {
	if (exitCode === 0) return { ok: true, code: null, detail: null };

	return { ok: false, code, detail: stderr.trim() || `FFmpeg exited with code ${exitCode}` };
}

/**
 * Proves the accelerator can hardware-decode, not just encode: streaming decodes
 * at the input and the plugin frame/sprite paths lean on the decoder (core
 * trickplay is CPU-only). Generates a tiny H.264 elementary stream, then decodes
 * it with the accelerator's input args. Runs at boot after the test encode, and
 * on demand from admin diagnostics with the scaled CPU timeout.
 *
 * The probe file lives in the cache dir, not the transcodes tmp dir: the boot
 * probe overlaps the startup cleanup that wipes transcodes, and a probe file
 * deleted mid-run would report a false decode failure.
 */
export async function runHwaccelDecodeTest(hw: DetectedHwaccel, timeoutMs?: number): Promise<DecodeTestResult> {
	if (hw.type === "none") return { ok: false, code: "ffmpeg.hwaccel.none_effective", detail: null };

	const budgetMs = timeoutMs ?? decodeTestTimeoutMs();
	const probeDir = serverConfig.paths.cache;
	await createDirectory(probeDir);

	return await withTempPath(join(probeDir, "hwaccel_decode_probe"), ".bin", async (probePath) => {
		// Raw H.264 elementary stream with a .bin suffix — no temp file may look like
		// a media file, cleanup helpers refuse to delete those.
		const generate = await runFfmpegDiagnostic(
			[
				...FFMPEG_QUIET_ARGS,
				...FFMPEG_LAVFI_INPUT_ARGS,
				"-f",
				"lavfi",
				"-i",
				"testsrc2=s=256x144:d=0.5:r=10",
				"-frames:v",
				"5",
				"-c:v",
				"libx264",
				"-preset",
				"ultrafast",
				"-pix_fmt",
				"yuv420p",
				"-f",
				"h264",
				"-y",
				probePath,
			],
			budgetMs,
			{ stdout: "ignore" },
		);
		const generated = diagnosticResult(generate.exitCode, generate.stderr, "ffmpeg.decode_test.generate_failed");
		if (!generated.ok) return generated;

		const decode = await runFfmpegDiagnostic(
			[...FFMPEG_QUIET_ARGS, ...hardwareDecodeArgs(hw), ...FFMPEG_FILE_INPUT_ARGS, "-i", probePath, "-frames:v", "2", "-f", "null", "-"],
			budgetMs,
			{ stdout: "ignore" },
		);
		return diagnosticResult(decode.exitCode, decode.stderr, "ffmpeg.decode_test.decode_failed");
	});
}
