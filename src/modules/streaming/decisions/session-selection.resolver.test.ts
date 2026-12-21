import { afterAll, describe, expect, test } from "bun:test";

import { buildDecisionStreamMapArgs } from "@/integrations/ffmpeg/output/ffmpeg.hls-muxer";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { resolveSessionSelection, type SessionSelectionInput } from "./session-selection.resolver";

// Tone-map availability depends on the host's ffmpeg build. Pin a usable filter
// so the HDR decisions here describe what an ffmpeg with zscale would emit.
mockModuleWithRealExports("@/integrations/ffmpeg/capabilities/ffmpeg.capabilities", {
	resolveToneMapConfig: () => ({ method: "zscale", algorithm: "bt2390" }),
});

afterAll(() => {
	restoreModuleMocks();
});

function createInput(overrides: Partial<SessionSelectionInput> = {}): SessionSelectionInput {
	return {
		file: {
			duration: 1200,
			bitRate: 5_000_000,
			formatName: "matroska",
			videoStreams: [{ index: 0, isDefault: true, codecName: "h264", profile: "high", pixelFormat: "yuv420p", frameRate: "24000/1001" }],
			audioStreams: [
				{ index: 1, isDefault: true, language: "pol", codecName: "aac", channels: 2 },
				{ index: 2, isDefault: false, language: "eng", codecName: "aac", channels: 6 },
			],
			subtitles: [
				{ id: "sub-1", language: "pol", isDefault: true, isForced: false, streamIndex: 3, type: "embedded" },
				{ id: "sub-2", language: "eng", isDefault: false, isForced: false, streamIndex: 4, type: "embedded" },
			],
		},
		preferences: { audioLanguage: null, subtitleLanguage: null, subtitlesEnabled: true, forcedSubtitlesOnly: false },
		capabilitiesQuery: {},
		capabilities: { videoCodecs: ["h264"], audioCodecs: ["aac"] },
		smartSelectionEnabled: false,
		...overrides,
	};
}

describe("session selection resolver", () => {
	test("without any saved or profile language the default audio track stays and no subtitle is selected", () => {
		const selection = resolveSessionSelection(createInput({ perTitlePreferences: null }));

		expect(selection.videoCodec).toBe("h264");
		expect(selection.audioStream?.index).toBe(1);
		expect(selection.subtitle).toBeUndefined();
		expect(selection.playbackPreferences.subtitlesEnabled).toBe(true);
		expect(selection.decision.mode).toBe("direct-stream");
	});

	test("audio matching the preferred language suppresses full subtitles and picks forced ones", () => {
		const selection = resolveSessionSelection(
			createInput({
				preferences: { audioLanguage: "pol", subtitleLanguage: "pol", subtitlesEnabled: true, forcedSubtitlesOnly: false },
			}),
		);

		expect(selection.subtitle).toBeUndefined();

		const withForced = createInput({
			preferences: { audioLanguage: "pol", subtitleLanguage: "pol", subtitlesEnabled: true, forcedSubtitlesOnly: false },
		});
		withForced.file.subtitles = [
			{ id: "sub-forced", language: "pol", isDefault: false, isForced: true, streamIndex: 5, type: "embedded" },
			...withForced.file.subtitles,
		];

		expect(resolveSessionSelection(withForced).subtitle?.id).toBe("sub-forced");
	});

	test("audio differing from the preferred language selects that language's subtitles", () => {
		const selection = resolveSessionSelection(
			createInput({
				preferences: { audioLanguage: "eng", subtitleLanguage: "pol", subtitlesEnabled: true, forcedSubtitlesOnly: false },
				capabilitiesQuery: { audioStreamIndex: 2 },
			}),
		);

		expect(selection.audioStream?.index).toBe(2);
		expect(selection.subtitle?.id).toBe("sub-1");
	});

	test("per-title languages override profile preferences", () => {
		const selection = resolveSessionSelection(
			createInput({
				preferences: { audioLanguage: null, subtitleLanguage: null, subtitlesEnabled: true, forcedSubtitlesOnly: false },
				perTitlePreferences: { subtitleLanguage: "eng" },
			}),
		);

		// Polish audio stays, but the per-title subtitle language (eng) differs from
		// the audio language, so the English subtitle is selected.
		expect(selection.audioStream?.index).toBe(1);
		expect(selection.subtitle?.id).toBe("sub-2");
	});

	test("a saved series subtitle language wins over a different profile language", () => {
		const selection = resolveSessionSelection(
			createInput({
				preferences: { audioLanguage: "pol", subtitleLanguage: "pol", subtitlesEnabled: true, forcedSubtitlesOnly: false },
				perTitlePreferences: { subtitleLanguage: "eng" },
			}),
		);

		expect(selection.audioStream?.index).toBe(1);
		expect(selection.subtitle?.id).toBe("sub-2");
	});

	test("a saved series audio language wins over a different profile language", () => {
		const selection = resolveSessionSelection(
			createInput({
				preferences: { audioLanguage: "pol", subtitleLanguage: null, subtitlesEnabled: true, forcedSubtitlesOnly: false },
				perTitlePreferences: { audioLanguage: "eng" },
			}),
		);

		expect(selection.audioStream?.index).toBe(2);
		expect(selection.subtitle).toBeUndefined();
	});

	test("cleared series languages fall back to the profile languages", () => {
		const selection = resolveSessionSelection(
			createInput({
				preferences: { audioLanguage: "eng", subtitleLanguage: "pol", subtitlesEnabled: true, forcedSubtitlesOnly: false },
				perTitlePreferences: { audioLanguage: null, subtitleLanguage: null },
			}),
		);

		expect(selection.audioStream?.index).toBe(2);
		expect(selection.subtitle?.id).toBe("sub-1");
	});

	test("a saved per-title null turns subtitles off despite the global default", () => {
		const selection = resolveSessionSelection(createInput({ savedSubtitleId: null, hasActiveProgress: true }));

		expect(selection.subtitle).toBeUndefined();
		expect(selection.playbackPreferences.subtitlesEnabled).toBe(false);
	});

	test("a saved per-title subtitle id pins that subtitle", () => {
		const selection = resolveSessionSelection(createInput({ savedSubtitleId: "sub-2", hasActiveProgress: true }));

		expect(selection.subtitle?.id).toBe("sub-2");
		expect(selection.playbackPreferences.subtitlesEnabled).toBe(true);
	});

	test("a saved per-title choice is ignored without active progress", () => {
		const selection = resolveSessionSelection(
			createInput({
				savedSubtitleId: null,
				preferences: { audioLanguage: null, subtitleLanguage: "eng", subtitlesEnabled: true, forcedSubtitlesOnly: false },
			}),
		);

		// The stale pin no longer applies — the preference decides instead.
		expect(selection.subtitle?.id).toBe("sub-2");
		expect(selection.playbackPreferences.subtitlesEnabled).toBe(true);
	});
});

describe("session selection resolver: absent or unknown video codec", () => {
	test("a file with no video stream is not forced into a video transcode", () => {
		const input = createInput();
		input.file.videoStreams = [];

		const selection = resolveSessionSelection(input);

		expect(selection.videoCodec).toBeNull();
		expect(selection.decision).toMatchObject({ mode: "direct-stream", videoTranscode: false });
	});

	test("a video stream with an unknown codec is transcoded", () => {
		const input = createInput();
		input.file.videoStreams = [{ index: 0, isDefault: true, codecName: null }];

		const selection = resolveSessionSelection(input);

		expect(selection.videoCodec).toBeNull();
		expect(selection.decision).toMatchObject({ mode: "transcode", videoTranscode: true, audioTranscode: false });
	});
});

describe("session selection resolver: bitrate from streams when the container rate is unknown", () => {
	function inputWithStreamRates(videoBitRate: number | null, audioBitRate: number | null, maxBitrate: number): SessionSelectionInput {
		const input = createInput({ capabilities: { videoCodecs: ["h264"], audioCodecs: ["aac"], maxBitrate } });
		input.file.bitRate = null;
		input.file.videoStreams = [
			{ index: 0, isDefault: true, codecName: "h264", profile: "high", pixelFormat: "yuv420p", frameRate: "24", bitRate: videoBitRate },
		];
		input.file.audioStreams = [{ index: 1, isDefault: true, language: "pol", codecName: "aac", channels: 2, bitRate: audioBitRate }];
		return input;
	}

	test("remuxes a file whose mapped streams fit the client cap despite an unknown container rate", () => {
		const selection = resolveSessionSelection(inputWithStreamRates(4_000_000, 192_000, 5000));

		expect(selection.decision).toMatchObject({ mode: "direct-stream", videoTranscode: false });
	});

	test("transcodes at the client cap when the summed stream rates exceed it", () => {
		const selection = resolveSessionSelection(inputWithStreamRates(4_000_000, 192_000, 4000));

		expect(selection.decision).toMatchObject({ mode: "transcode", videoTranscode: true, videoBitrateKbps: 4000 });
	});

	test("transcodes at the client cap when the mapped audio rate is unknown", () => {
		const selection = resolveSessionSelection(inputWithStreamRates(4_000_000, null, 5000));

		expect(selection.decision).toMatchObject({ mode: "transcode", videoTranscode: true, videoBitrateKbps: 5000 });
	});

	test("transcodes at the client cap when no mapped stream discloses a rate", () => {
		const selection = resolveSessionSelection(inputWithStreamRates(null, null, 5000));

		expect(selection.decision).toMatchObject({ mode: "transcode", videoTranscode: true, videoBitrateKbps: 5000 });
	});

	test("remuxes a video-only file whose single stream fits the client cap", () => {
		const input = inputWithStreamRates(4_000_000, null, 5000);
		input.file.audioStreams = [];

		const selection = resolveSessionSelection(input);

		expect(selection.decision).toMatchObject({ mode: "direct-stream", videoTranscode: false });
	});
});

describe("session selection resolver: remembered audio track", () => {
	test("an active title reopens on its remembered audio track", () => {
		const selection = resolveSessionSelection(
			createInput({
				savedAudioStreamIndex: 2,
				hasActiveProgress: true,
				preferences: { audioLanguage: "pol", subtitleLanguage: null, subtitlesEnabled: true, forcedSubtitlesOnly: false },
			}),
		);

		expect(selection.audioStream?.index).toBe(2);
	});

	test("the remembered track's codec drives the playback decision", () => {
		const file = createInput().file;
		for (const stream of file.audioStreams) {
			if (stream.index === 2) stream.codecName = "eac3";
		}

		// Capabilities only list aac; the smart pick (aac) would direct-play, but
		// the remembered E-AC-3 track must be transcoded.
		const selection = resolveSessionSelection(createInput({ file, savedAudioStreamIndex: 2, hasActiveProgress: true }));

		expect(selection.audioStream?.index).toBe(2);
		expect(selection.decision.audioTranscode).toBe(true);
	});

	test("remembered audio track is ignored without active progress", () => {
		const selection = resolveSessionSelection(
			createInput({
				savedAudioStreamIndex: 2,
				preferences: { audioLanguage: "pol", subtitleLanguage: null, subtitlesEnabled: true, forcedSubtitlesOnly: false },
			}),
		);

		expect(selection.audioStream?.index).toBe(1);
	});

	test("explicit request index beats the remembered audio track", () => {
		const selection = resolveSessionSelection(
			createInput({
				savedAudioStreamIndex: 1,
				hasActiveProgress: true,
				capabilitiesQuery: { audioStreamIndex: 2 },
			}),
		);

		expect(selection.audioStream?.index).toBe(2);
	});

	test("an unknown saved subtitle id falls back to the preference-based selection", () => {
		const selection = resolveSessionSelection(
			createInput({
				savedSubtitleId: "sub-gone",
				hasActiveProgress: true,
				preferences: { audioLanguage: null, subtitleLanguage: "eng", subtitlesEnabled: true, forcedSubtitlesOnly: false },
			}),
		);

		expect(selection.subtitle?.id).toBe("sub-2");
		expect(selection.playbackPreferences.subtitlesEnabled).toBe(true);
	});

	test("explicit audio stream index overrides the language preference", () => {
		const selection = resolveSessionSelection(
			createInput({
				capabilitiesQuery: { audioStreamIndex: 2 },
				preferences: { audioLanguage: "pol", subtitleLanguage: null, subtitlesEnabled: true, forcedSubtitlesOnly: false },
			}),
		);

		expect(selection.audioStream?.index).toBe(2);
		// Without a subtitle language preference the smart selection stays empty
		// even though the English track was chosen explicitly.
		expect(selection.subtitle).toBeUndefined();
	});

	test("audio language preference drives stream selection when smart selection is on", () => {
		const selection = resolveSessionSelection(
			createInput({
				preferences: { audioLanguage: "eng", subtitleLanguage: null, subtitlesEnabled: true, forcedSubtitlesOnly: false },
				smartSelectionEnabled: true,
			}),
		);

		expect(selection.audioStream?.language).toBe("eng");
	});
});

describe("session selection resolver: disabled subtitles", () => {
	test("disabled subtitles yield no subtitle", () => {
		const selection = resolveSessionSelection(
			createInput({
				preferences: { audioLanguage: null, subtitleLanguage: null, subtitlesEnabled: false, forcedSubtitlesOnly: false },
			}),
		);

		expect(selection.subtitle).toBeUndefined();
	});

	test("falls back to the first stream when none is default", () => {
		const input = createInput();
		input.file = {
			...input.file,
			videoStreams: [{ index: 5, isDefault: false, codecName: "hevc", profile: null, pixelFormat: null, frameRate: null }],
		};

		const selection = resolveSessionSelection(input);

		expect(selection.videoCodec).toBe("hevc");
	});

	test("maps the default video stream when it is not the first one", () => {
		const input = createInput({
			capabilities: { videoCodecs: ["h265"], audioCodecs: ["aac"] },
		});
		input.file = {
			...input.file,
			videoStreams: [
				{ index: 0, isDefault: false, codecName: "h264", profile: "high", pixelFormat: "yuv420p", frameRate: "24" },
				{ index: 3, isDefault: true, codecName: "hevc", profile: "Main", pixelFormat: "yuv420p", frameRate: "24" },
			],
		};

		const selection = resolveSessionSelection(input);

		expect(selection.videoCodec).toBe("hevc");
		expect(buildDecisionStreamMapArgs(selection.decision)).toEqual(["-map", "0:3", "-map", "0:1?", "-map", "-0:s"]);
	});

	test("toneMapToSdr transcodes an HDR source the client could pass through", () => {
		const hdrFile = {
			...createInput().file,
			videoStreams: [
				{ index: 0, isDefault: true, codecName: "hevc", pixelFormat: "yuv420p10le", colorTransfer: "smpte2084", frameRate: "24000/1001" },
			],
		};
		const capabilities = { videoCodecs: ["h265", "h265-10bit"], audioCodecs: ["aac"], hdrTransfers: ["smpte2084"] };
		const preferences = { audioLanguage: null, subtitleLanguage: null, subtitlesEnabled: true, forcedSubtitlesOnly: false };

		const passthrough = resolveSessionSelection(createInput({ file: hdrFile, capabilities, preferences }));
		const toneMapped = resolveSessionSelection(
			createInput({ file: hdrFile, capabilities, preferences: { ...preferences, hdrMode: "toneMapToSdr" } }),
		);

		expect(passthrough.decision).toMatchObject({ mode: "direct-stream", hdrPassthrough: true });
		expect(toneMapped.decision).toMatchObject({ mode: "transcode", tonemap: true });
	});
	test("a profile bitrate cap lowers the requested bitrate", () => {
		const selection = resolveSessionSelection(
			createInput({
				preferences: {
					audioLanguage: null,
					subtitleLanguage: null,
					subtitlesEnabled: true,
					forcedSubtitlesOnly: false,
					maxStreamingBitrateKbps: 4000,
				},
			}),
		);

		expect(selection.decision).toMatchObject({ mode: "transcode", videoBitrateKbps: 4000 });
	});

	test("the client bitrate cap wins when it is lower than the profile cap", () => {
		const selection = resolveSessionSelection(
			createInput({
				capabilities: { videoCodecs: ["h264"], audioCodecs: ["aac"], maxBitrate: 2000 },
				preferences: {
					audioLanguage: null,
					subtitleLanguage: null,
					subtitlesEnabled: true,
					forcedSubtitlesOnly: false,
					maxStreamingBitrateKbps: 4000,
				},
			}),
		);

		expect(selection.decision).toMatchObject({ mode: "transcode", videoBitrateKbps: 2000 });
	});
});
