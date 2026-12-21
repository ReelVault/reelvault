import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { TranscodeConfig } from "@reelvault/sdk/common";

import { segmentStartNumber } from "@/integrations/ffmpeg/output/ffmpeg.hls-muxer";
import { parseSegmentName } from "@/modules/streaming/utils/segment-name.utils";
import { removeTree } from "@/utils/filesystem/directory.utils";

import { createMockPlaybackDecision } from "../../../../tests/helpers/streaming.helper";
import { ImplicitSeekCoordinator } from "./implicit-seek.coordinator";
import { SegmentLookup } from "./segment.lookup";
import { SegmentService, type ServiceDependencies } from "./segment.service";

const SEGMENT = "seg_5.m4s";
const TRANSCODE_CONFIG: TranscodeConfig = {
	maxSessions: 2,
	inactivityTimeout: 60_000,
	cleanupInterval: 60_000,
	tempRootDir: "/tmp/reelvault-segments",
	hlsSegmentDuration: 6,
};
const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map(async (directory) => await removeTree(directory)));
});

interface ServiceOptions {
	seeking?: boolean | undefined;
	seekArmed?: boolean | undefined;
	sessionStartTime?: number;
	firstSegmentIndex?: number | undefined;
}

function createService(options: ServiceOptions = {}) {
	const sessionDir = mkdtempSync(join(tmpdir(), "reelvault-segments-"));
	temporaryDirectories.push(sessionDir);
	const calls = {
		keepAlive: [] as string[],
		seekTo: [] as Array<{ sessionId: string; startTime: number }>,
		broadcasts: [] as Array<{ event: string; payload: unknown }>,
		requireSession: [] as string[],
	};
	// The encoder writes the segment only once the implicit seek has restarted it.
	let seeked = false;

	const sessionStartTime = options.sessionStartTime ?? 30;
	const runtime = {
		keepAlive: (sessionId: string) => {
			calls.keepAlive.push(sessionId);
		},
		beginSegment: () => {
			/* intentionally empty */
		},
		endSegment: () => {
			/* intentionally empty */
		},
		getSessionStartTime: () => sessionStartTime,
		getFirstSegmentIndex: () => options.firstSegmentIndex,
		getSegmentInfo: (segment: string) => parseSegmentName(segment, TRANSCODE_CONFIG.hlsSegmentDuration),
		getFilePath: (_sessionId: string, name: string) => join(sessionDir, name),
		isSessionSeeking: () => options.seeking ?? false,
		getSessionDecision: () => (options.seekArmed === false ? undefined : createMockPlaybackDecision({ mode: "transcode" })),
		seekTo: async (sessionId: string, startTime: number) => {
			calls.seekTo.push({ sessionId, startTime });
			await writeFile(join(sessionDir, SEGMENT), "seeked segment bytes");
			seeked = true;

			return { startTime, reusedBuffer: false };
		},
	};

	// Only the wait for the encoder is stubbed: it stands in for ffmpeg's output. Existence checks and reads use the real file system.
	const lookup = new SegmentLookup({
		waitForFile: () => {
			if (!seeked) throw new Error("timeout");
		},
	});

	const implicitSeek = new ImplicitSeekCoordinator({
		sendToSession: (_sessionId, event, payload) => {
			calls.broadcasts.push({ event, payload });
		},
	});

	const dependencies: ServiceDependencies = {
		requireSession: (sessionId) => {
			calls.requireSession.push(sessionId);
		},
		runtime,
		lookup,
		implicitSeek,
	};

	return { service: new SegmentService(dependencies), calls, sessionDir };
}

describe("segment service", () => {
	test("serves an existing segment after keeping the session alive", async () => {
		const { service, calls, sessionDir } = createService();
		await writeFile(join(sessionDir, SEGMENT), "existing segment bytes");

		const result = await service.get("session-1", SEGMENT);

		expect(await result.text()).toBe("existing segment bytes");
		expect(calls.keepAlive).toEqual(["session-1"]);
		expect(calls.seekTo).toEqual([]);
	});

	test("rejects a segment before the session start when the start number is not known", async () => {
		const { service } = createService({ sessionStartTime: 36 });

		await expect(service.get("session-1", SEGMENT)).rejects.toMatchObject({ category: "not_found", code: "stream.segment_obsolete" });
	});

	test("accepts the first segment when the session starts off the segment grid", async () => {
		const sessionStartTime = 340.2;
		const firstSegmentIndex = segmentStartNumber(sessionStartTime, TRANSCODE_CONFIG);
		const { service, sessionDir } = createService({ sessionStartTime, firstSegmentIndex });
		await writeFile(join(sessionDir, "seg_56.m4s"), "first segment bytes");

		const result = await service.get("session-1", "seg_56.m4s");

		expect(await result.text()).toBe("first segment bytes");
	});

	test("rejects the segment before the first one ffmpeg writes", async () => {
		const sessionStartTime = 340.2;
		const { service } = createService({
			sessionStartTime,
			firstSegmentIndex: segmentStartNumber(sessionStartTime, TRANSCODE_CONFIG),
		});

		await expect(service.get("session-1", "seg_55.m4s")).rejects.toMatchObject({
			category: "not_found",
			code: "stream.segment_obsolete",
		});
	});

	test("accepts the first segment of a session that starts on the segment grid", async () => {
		const sessionStartTime = 342;
		const firstSegmentIndex = segmentStartNumber(sessionStartTime, TRANSCODE_CONFIG);
		const { service, sessionDir } = createService({ sessionStartTime, firstSegmentIndex });
		await writeFile(join(sessionDir, "seg_57.m4s"), "aligned segment bytes");

		const result = await service.get("session-1", "seg_57.m4s");

		expect(await result.text()).toBe("aligned segment bytes");
	});

	test("rejects invalid segment names before touching the session", async () => {
		const { service, calls } = createService();

		await expect(service.get("session-1", "../escape.m4s")).rejects.toMatchObject({
			category: "validation",
			code: "stream.segment_name_invalid",
		});
		expect(calls.requireSession).toEqual([]);
	});

	test("triggers an implicit seek for far-future segments and announces it", async () => {
		const { service, calls } = createService({ sessionStartTime: 0 });

		const result = await service.get("session-1", SEGMENT);

		expect(await result.text()).toBe("seeked segment bytes");
		expect(calls.seekTo).toEqual([{ sessionId: "session-1", startTime: 30 }]);
		expect(calls.broadcasts).toEqual([
			{ event: "playback:session:seeked", payload: { sessionId: "session-1", startTime: 30, position: 30 } },
		]);
	});

	test("fails fast when the session has no decision yet", async () => {
		const { service } = createService({ seekArmed: false, sessionStartTime: 0 });

		await expect(service.get("session-1", SEGMENT)).rejects.toMatchObject({ category: "timeout", code: "stream.not_ready" });
	});

	test("rejects segments during an ongoing seek without implicit seek", async () => {
		const { service, calls } = createService({ seeking: true });

		await expect(service.get("session-1", SEGMENT)).rejects.toMatchObject({ category: "not_found", code: "stream.segment_not_found" });
		expect(calls.seekTo).toEqual([]);
	});
});
