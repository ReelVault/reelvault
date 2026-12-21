import { describe, expect, test } from "bun:test";

import { SOFTWARE_HWACCEL } from "@/integrations/ffmpeg/capabilities/hwaccel.utils";

import { createMockPlaybackDecision } from "../../../../tests/helpers/streaming.helper";
import { SessionStore } from "./session-state/session.store";
import { buildSessionDiagnostics } from "./session-views.mapper";

function createSession() {
	const store = new SessionStore();

	return store.register({
		id: "s1",
		mediaFileId: "file-1",
		profileId: "profile-1",
		decision: createMockPlaybackDecision(),
		inputPath: "/media/f.mkv",
		tempDir: "/tmp/s1",
	});
}

describe("session diagnostics view", () => {
	test("exposes the bitrate-limit reason code to diagnostics clients", () => {
		const session = createSession();
		session.decision = createMockPlaybackDecision({
			reasons: {
				video: { code: "video.bitrate_limit", params: { bitrateKbps: 2500, limitKbps: 2500 } },
				audio: { code: "audio.copy" },
			},
		});

		const diagnostics = buildSessionDiagnostics(session, { hwaccel: SOFTWARE_HWACCEL, toneMapMethod: "none" });

		expect(diagnostics.reasons.video).toEqual({ code: "video.bitrate_limit", params: { bitrateKbps: 2500, limitKbps: 2500 } });
	});

	test("reports the negotiated HDR status instead of inferring it from tone mapping", () => {
		const session = createSession();
		session.decision = createMockPlaybackDecision({
			tonemap: true,
			reasons: {
				video: { code: "video.transcode_hdr", params: { hdrStatus: "toneMapped", toneMapped: true } },
				audio: { code: "audio.copy" },
			},
		});

		const diagnostics = buildSessionDiagnostics(session, { hwaccel: SOFTWARE_HWACCEL, toneMapMethod: "none" });

		expect(diagnostics.hdrStatus).toBe("toneMapped");
	});

	test("exposes the applied audio filters and their reason to diagnostics clients", () => {
		const session = createSession();
		session.decision = createMockPlaybackDecision({
			reasons: {
				video: { code: "video.copy" },
				audio: {
					code: "audio.transcode",
					params: { audioFilters: "aresample=async=1:first_pts=0,loudnorm=I=-23:TP=-2:LRA=11", audioFilterReason: "loudnorm" },
				},
			},
		});

		const diagnostics = buildSessionDiagnostics(session, { hwaccel: SOFTWARE_HWACCEL, toneMapMethod: "none" });

		expect(diagnostics.audioFilters).toBe("aresample=async=1:first_pts=0,loudnorm=I=-23:TP=-2:LRA=11");
		expect(diagnostics.audioFilterReason).toBe("loudnorm");
	});

	test("reports encode seconds to two decimals and tonemapping as negotiated", () => {
		const session = createSession();
		session.transcodePositionMs = 12_345;
		session.transcodePercent = 42;
		session.transcodeSpeed = "3.1x";

		const diagnostics = buildSessionDiagnostics(session, { hwaccel: SOFTWARE_HWACCEL, toneMapMethod: "none" });

		expect(diagnostics).toMatchObject({
			encodePositionSeconds: 12.35,
			encodePercent: 42,
			encodeSpeed: "3.1x",
			tonemapped: false,
			toneMapMethod: "none",
		});
	});
});
