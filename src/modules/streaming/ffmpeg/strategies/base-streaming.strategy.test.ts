import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { TranscodeConfig } from "@reelvault/sdk/common";
import type { Subprocess } from "bun";

import type { FFmpegProgress } from "@/integrations/ffmpeg/args/ffmpeg.builder";
import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import { SessionStore } from "@/modules/streaming/runtime/session-state/session.store";
import { transcodeProgressMonitor } from "@/modules/streaming/runtime/transcode-progress.monitor";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { createMockPlaybackDecision } from "../../../../../tests/helpers/streaming.helper";
import { TranscodeStrategy } from "./transcode.strategy";

const config: TranscodeConfig = {
	maxSessions: 2,
	inactivityTimeout: 60_000,
	cleanupInterval: 60_000,
	tempRootDir: "/tmp/reelvault-strategies",
	hlsSegmentDuration: 4,
};

const fakeSubprocess = {
	pid: 1,
	exitCode: null,
	signalCode: null,
	exited: new Promise<never>(() => {
		// never settles — the fake process is never asked to exit
	}),
	kill: () => {
		// nothing to kill
	},
} as unknown as Subprocess;

const activeStubs: Array<{ restore(): void }> = [];
let progressCallback: ((progress: FFmpegProgress) => void) | undefined;

afterEach(() => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	spyOn(ffMpegService, "create").mockRestore();
	progressCallback = undefined;
});

describe("BaseStreamingStrategy progress gate", () => {
	test("ten rapid stats lines make the same two operation writes with two detached calls", async () => {
		const root = mkdtempSync(join(tmpdir(), "reelvault-progress-gate-"));
		const input = join(root, "input.mkv");
		writeFileSync(input, "not-a-real-media-file");
		const sessionId = `rapid-${randomUUID()}`;
		const operationId = "op-rapid";
		const store = new SessionStore();
		store.register({
			id: sessionId,
			mediaFileId: "file-1",
			profileId: "p1",
			decision: createMockPlaybackDecision({ mode: "transcode" }),
			inputPath: input,
			tempDir: join(root, "out"),
			durationMs: 600_000,
		});
		store.setSessionOperation(sessionId, operationId);
		transcodeProgressMonitor.attachStore(store);

		const writes: Array<[string, number]> = [];
		const clock: MethodStub = stubMethod(Date, "now", () => 1_000_000);
		const updateProgress = stubMethod(workerOperationRepository, "updateProgress", (id, percent) => {
			writes.push([String(id), Number(percent)]);

			return Promise.resolve();
		});
		activeStubs.push(clock, updateProgress);

		const original = transcodeProgressMonitor.onFfmpegProgress.bind(transcodeProgressMonitor);
		let detached = 0;
		const progressSpy = spyOn(transcodeProgressMonitor, "onFfmpegProgress").mockImplementation(async (id, progress) => {
			detached += 1;
			await original(id, progress);
		});

		const builder = {
			inputArgs: () => builder,
			input: () => builder,
			outputArgs: () => builder,
			withOperationLog: () => builder,
			purpose: () => builder,
			label: () => builder,
			onError: () => builder,
			onProgress: (cb: (progress: FFmpegProgress) => void) => {
				progressCallback = cb;

				return builder;
			},
			onExit: () => builder,
			run: () => fakeSubprocess,
		};
		spyOn(ffMpegService, "create").mockReturnValue(builder as unknown as ReturnType<typeof ffMpegService.create>);

		try {
			await new TranscodeStrategy(config).startSession({
				sessionId,
				inputPath: input,
				outputDir: join(root, "out"),
				decision: createMockPlaybackDecision({ mode: "transcode" }),
			});
			if (!progressCallback) throw new Error("transcode strategy did not register a progress callback");

			for (let minute = 1; minute <= 10; minute += 1) {
				progressCallback({ frame: minute, fps: 30, time: `00:${String(minute).padStart(2, "0")}:00.000`, speed: "1.0x" });
			}

			expect(writes).toEqual([
				[operationId, 10],
				[operationId, 100],
			]);
			expect(detached).toBe(2);
		} finally {
			progressSpy.mockRestore();
			removeTreeSync(root);
		}
	});
});
