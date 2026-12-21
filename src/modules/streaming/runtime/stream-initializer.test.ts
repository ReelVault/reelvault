import { describe, expect, test } from "bun:test";

import type { PlaybackDecision } from "@reelvault/sdk/common";

import { StreamInitializer, type StreamInitializerDependencies } from "./stream.initializer";

const decision: PlaybackDecision = {
	mode: "direct-stream",
	videoTranscode: false,
	audioTranscode: false,
	reason: "test",
};

function dependencies(overrides: Partial<StreamInitializerDependencies> = {}): StreamInitializerDependencies {
	return {
		startSession: async () => undefined,
		resolveTimelineStart: async (_mode, _path, offset) => offset,
		discardSession: async () => undefined,
		releaseSessionReservation: () => undefined,
		...overrides,
	};
}

describe("StreamInitializer", () => {
	test("starts a session and always releases its reservation", async () => {
		const calls: string[] = [];
		const initializer = new StreamInitializer(
			dependencies({
				startSession: ({ startTime, operationId }) => {
					calls.push(`start:${startTime}:${operationId}`);

					return Promise.resolve();
				},
				releaseSessionReservation: () => calls.push("release"),
			}),
		);

		const result = await initializer.initialize(
			{ sessionId: "session-1", mediaFileId: "media-1", filePath: "/media/movie.mkv", decision },
			{ correlationId: "operation-1" },
		);

		expect(result).toEqual({ success: true, message: "Session started for session-1" });
		expect(calls).toEqual(["start:0:operation-1", "release"]);
	});

	test("resumes a switched session at its position with a keyframe-aligned timeline", async () => {
		const calls: Array<{ startTime: number; timelineStart: number; excludeSessionId: string | undefined }> = [];
		const initializer = new StreamInitializer(
			dependencies({
				startSession: ({ startTime, timelineStart, excludeSessionId }) => {
					calls.push({ startTime, timelineStart, excludeSessionId });

					return Promise.resolve();
				},
				resolveTimelineStart: async (_mode, _path, offset) => offset - 2,
			}),
		);

		await initializer.initialize(
			{
				sessionId: "session-2",
				mediaFileId: "media-1",
				filePath: "/media/movie.mkv",
				decision,
				startTime: 120,
				excludeSessionId: "session-old",
			},
			{},
		);

		expect(calls).toEqual([{ startTime: 120, timelineStart: 118, excludeSessionId: "session-old" }]);
	});

	test("releases the reservation before discarding the session after a start failure", async () => {
		const startError = new Error("ffmpeg failed");
		const calls: string[] = [];
		const initializer = new StreamInitializer(
			dependencies({
				startSession: () => Promise.reject(startError),
				discardSession: () => {
					calls.push("discard");

					return Promise.resolve();
				},
				releaseSessionReservation: () => calls.push("release"),
			}),
		);

		await expect(
			initializer.initialize({ sessionId: "session-1", mediaFileId: "media-1", filePath: "/media/movie.mkv", decision }, {}),
		).rejects.toMatchObject({ category: "internal", cause: startError });

		// discardSession() no-ops while the reservation is pending — release must run first.
		expect(calls).toEqual(["release", "discard"]);
	});
});
