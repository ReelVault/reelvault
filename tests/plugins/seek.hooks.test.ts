import { afterEach, describe, expect, it } from "bun:test";

import { rejectPluginHook } from "@reelvault/sdk/plugin";

import { createMockPlaybackDecision } from "../helpers/streaming.helper";
import { waitFor } from "../helpers/wait.helper";

const { pluginHookBus } = await import("@/system/extensions/plugin.hooks");
const { pluginEventBus } = await import("@/system/extensions/plugin.events");
const { SeekService } = await import("@/modules/streaming/seeking/seek.service");

const unsubscribers: Array<() => void> = [];

afterEach(() => {
	for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
});

/** A seek service over a 600 second file; the live session is an injected seam that records each seek target. */
function createService() {
	const seekTargets: number[] = [];
	const service = new SeekService({
		requireSession: () => ({ mediaFileId: "file-1", profileId: "profile-1" }),
		findForStreamingDuration: () => Promise.resolve({ duration: 600 }),
		getSession: () => ({ state: "active", decision: createMockPlaybackDecision({ mode: "direct-stream" }) }),
		seekTo: (_sessionId, position) => {
			seekTargets.push(position);

			return Promise.resolve({ startTime: position, reusedBuffer: false });
		},
	});

	return { service, seekTargets };
}

describe("beforeSeek hook on seek", () => {
	it("seeks to the position a hook clamps to", async () => {
		unsubscribers.push(pluginHookBus.register("seek-plugin", "beforeSeek", ({ candidate }) => ({ ...candidate, position: 300 })));
		const { service, seekTargets } = createService();

		const result = await service.seek("session-1", 900);

		expect(result.position).toBe(300);
		expect(seekTargets).toEqual([300]);
	});

	it("refuses a hook position beyond the file duration and seeks nowhere", async () => {
		unsubscribers.push(pluginHookBus.register("seek-plugin", "beforeSeek", ({ candidate }) => ({ ...candidate, position: 700 })));
		const { service, seekTargets } = createService();

		await expect(service.seek("session-1", 120)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.hook_candidate_invalid",
		});
		expect(seekTargets).toEqual([]);
	});

	it("refuses a hook position below zero", async () => {
		unsubscribers.push(pluginHookBus.register("seek-plugin", "beforeSeek", ({ candidate }) => ({ ...candidate, position: -1 })));
		const { service, seekTargets } = createService();

		await expect(service.seek("session-1", 120)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.hook_candidate_invalid",
		});
		expect(seekTargets).toEqual([]);
	});

	it("surfaces a hook rejection to the caller and seeks nowhere", async () => {
		unsubscribers.push(
			pluginHookBus.register("seek-plugin", "beforeSeek", () => {
				rejectPluginHook("seeking is locked");
			}),
		);
		const { service, seekTargets } = createService();

		await expect(service.seek("session-1", 120)).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.hook_rejected",
		});
		expect(seekTargets).toEqual([]);
	});

	it("seeks to the requested position when no hook is registered", async () => {
		const { service, seekTargets } = createService();

		const result = await service.seek("session-1", 120);

		expect(result.position).toBe(120);
		expect(seekTargets).toEqual([120]);
	});

	it("leaves a beyond-duration position to the core clamp when no hook is registered", async () => {
		const { service, seekTargets } = createService();

		const result = await service.seek("session-1", 900);

		expect(result.position).toBe(599);
		expect(seekTargets).toEqual([900]);
	});
});

describe("playback.seeked event", () => {
	it("announces the seek with the session and the position reported to the client", async () => {
		unsubscribers.push(pluginHookBus.register("seek-plugin", "beforeSeek", ({ candidate }) => ({ ...candidate, position: 300 })));
		const received: Array<{ sessionId: string; position: number }> = [];
		unsubscribers.push(
			pluginEventBus.on("event-observer", "playback.seeked", (payload) => {
				received.push({ sessionId: payload.sessionId, position: payload.position });
			}),
		);
		const { service } = createService();

		await service.seek("session-1", 900);
		await waitFor(() => received.length === 1);

		expect(received).toEqual([{ sessionId: "session-1", position: 300 }]);
	});
});
