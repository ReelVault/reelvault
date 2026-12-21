import { afterEach, describe, expect, test } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";
import { parseCapabilities } from "@/modules/streaming/sessions/session-request.mapper";

import { decidePlaybackMode } from "./playback-decision.resolver";

afterEach(() => systemSettingsStore.clearRuntimeValues());

describe("direct play for clients that name codecs differently", () => {
	test("remuxes HEVC for a client that reports hevc, hvc1 or an RFC 6381 string", () => {
		for (const videoCodecs of ["hevc", "hvc1", "hvc1.1.6.L93.B0"]) {
			const decision = decidePlaybackMode(
				{ videoCodec: "hevc", audioCodec: "aac", videoPixelFormat: "yuv420p" },
				parseCapabilities({ videoCodecs, audioCodecs: "mp4a.40.2" }),
			);

			expect(decision).toMatchObject({ mode: "direct-stream", videoTranscode: false, audioTranscode: false });
		}
	});

	test("remuxes 10-bit HEVC for a client that reports hevc-10bit", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: "hevc", audioCodec: "aac", videoPixelFormat: "yuv420p10le" },
			parseCapabilities({ videoCodecs: "hevc-10bit,hevc", audioCodecs: "aac" }),
		);

		expect(decision).toMatchObject({ mode: "direct-stream", videoTranscode: false });
	});

	test("copies EAC3 audio for a client that reports ec-3", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: "h264", audioCodec: "eac3", audioStartOffsetSeconds: 0 },
			parseCapabilities({ videoCodecs: "avc1.640028", audioCodecs: "ec-3" }),
		);

		expect(decision).toMatchObject({ mode: "direct-stream", audioTranscode: false });
	});
});

describe("unknown video codec", () => {
	test("transcodes a video stream whose codec is unknown instead of copying it blind", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: null, hasVideoStream: true, audioCodec: "aac" },
			{ videoCodecs: ["h264"], audioCodecs: ["aac"] },
		);

		expect(decision).toMatchObject({ mode: "transcode", videoTranscode: true, audioTranscode: false });
	});

	test("remuxes an audio-only file with no video stream and no video codec", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: null, hasVideoStream: false, audioCodec: "aac" },
			{ videoCodecs: ["h264"], audioCodecs: ["aac"] },
		);

		expect(decision).toMatchObject({ mode: "direct-stream", videoTranscode: false, audioTranscode: false });
	});
});

describe("streaming quality decision", () => {
	test("keeps the selected audio stream index in the playback decision", () => {
		expect(decidePlaybackMode({ videoCodec: "h264", audioCodec: "aac" }, { videoCodecs: ["h264"], audioCodecs: ["aac"] }, 3)).toMatchObject(
			{
				mode: "direct-stream",
				audioStreamIndex: 3,
			},
		);
	});

	test("forces video transcoding when a bitrate cap is requested", () => {
		expect(
			decidePlaybackMode({ videoCodec: "h264", audioCodec: "aac" }, { videoCodecs: ["h264"], audioCodecs: ["aac"], maxBitrate: 2500 }),
		).toMatchObject({
			mode: "transcode",
			videoTranscode: true,
			audioTranscode: false,
			videoBitrateKbps: 2500,
		});
	});

	test("still caps a source that exceeds the requested bitrate", () => {
		expect(
			decidePlaybackMode(
				{ videoCodec: "h264", audioCodec: "aac", bitRate: 8_000_000 },
				{ videoCodecs: ["h264"], audioCodecs: ["aac"], maxBitrate: 2500 },
			),
		).toMatchObject({ mode: "transcode", videoTranscode: true, videoBitrateKbps: 2500 });
	});

	test("remuxes when the source bitrate is already below the requested cap", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: "h264", audioCodec: "aac", bitRate: 4_000_000 },
			{ videoCodecs: ["h264"], audioCodecs: ["aac"], maxBitrate: 5000 },
		);
		expect(decision.mode).toBe("direct-stream");
		expect(decision.videoBitrateKbps).toBeUndefined();
	});

	test("transcodes 10-bit HEVC (Main10) even when the client reports h265", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: "hevc", audioCodec: "aac", videoProfile: "Main 10", videoPixelFormat: "yuv420p10le" },
			{ videoCodecs: ["h265"], audioCodecs: ["aac"] },
		);
		expect(decision).toMatchObject({ mode: "transcode", videoTranscode: true });
		expect(decision.reason).toContain("10-bit");
	});

	test("remuxes Main10 HEVC when the client reports h265-10bit", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: "hevc", audioCodec: "aac", videoProfile: "Main 10", videoPixelFormat: "yuv420p10le" },
			{ videoCodecs: ["h265", "h265-10bit"], audioCodecs: ["aac"] },
		);
		expect(decision.mode).toBe("direct-stream");
		expect(decision.videoTranscode).toBe(false);
	});

	test("remuxes 10-bit AV1 — profile 0 covers 8- and 10-bit", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: "av1", audioCodec: "aac", videoPixelFormat: "yuv420p10le" },
			{ videoCodecs: ["av1"], audioCodecs: ["aac"] },
		);
		expect(decision.mode).toBe("direct-stream");
	});

	test("transcodes 10-bit VP9 when the client reports only vp9", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: "vp9", audioCodec: "aac", videoPixelFormat: "yuv420p10le" },
			{ videoCodecs: ["vp9"], audioCodecs: ["aac"] },
		);
		expect(decision).toMatchObject({ mode: "transcode", videoTranscode: true });
	});

	test("transcodes 12-bit sources regardless of client reports", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: "av1", audioCodec: "aac", videoPixelFormat: "yuv420p12le" },
			{ videoCodecs: ["av1"], audioCodecs: ["aac"] },
		);
		expect(decision).toMatchObject({ mode: "transcode", videoTranscode: true });
		expect(decision.reason).toContain("12-bit");
	});

	test("transcodes H.264 High10 by profile even without pix_fmt data", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: "h264", audioCodec: "aac", videoProfile: "High 10" },
			{ videoCodecs: ["h264"], audioCodecs: ["aac"] },
		);
		expect(decision).toMatchObject({ mode: "transcode", videoTranscode: true });
	});
});

describe("streaming quality decision: 8-bit HEVC remux", () => {
	test("keeps 8-bit HEVC on the remux path", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: "hevc", audioCodec: "aac", videoProfile: "Main", videoPixelFormat: "yuv420p" },
			{ videoCodecs: ["h265"], audioCodecs: ["aac"] },
		);
		expect(decision.mode).toBe("direct-stream");
	});

	test("reports only the streams that are actually transcoded", () => {
		expect(decidePlaybackMode({ videoCodec: "hevc", audioCodec: "ac3" }, { videoCodecs: ["h265"], audioCodecs: ["aac"] })).toMatchObject({
			mode: "transcode",
			videoTranscode: false,
			audioTranscode: true,
			reason: "video:h265 copied; audio:ac3 → AAC",
		});
	});

	// The fMP4 muxer writes these codecs' sample entry from the track's first packet,
	// and the HLS segmenter writes the init segment at the first segment boundary.
	// A track already running by then is copied; a later or unknown start gets AAC.
	const ac3Client = (audioCodec: "ac3" | "eac3" | "truehd") => ({ videoCodecs: ["h265"], audioCodecs: [audioCodec, "aac"] });

	test.each(["ac3", "eac3"] as const)("copies %s audio that starts within the first segment", (audioCodec) => {
		const decision = decidePlaybackMode(
			{ videoCodec: "hevc", audioCodec, audioChannels: 6, audioStartOffsetSeconds: 0 },
			ac3Client(audioCodec),
		);

		expect(decision).toMatchObject({ mode: "direct-stream", audioTranscode: false });
	});

	test.each(["ac3", "eac3"] as const)("re-encodes %s audio that starts after the first segment", (audioCodec) => {
		const decision = decidePlaybackMode(
			{ videoCodec: "hevc", audioCodec, audioChannels: 6, audioStartOffsetSeconds: 18 },
			ac3Client(audioCodec),
		);

		expect(decision).toMatchObject({ mode: "transcode", videoTranscode: false, audioTranscode: true });
		expect(decision.reason).toContain(`audio:${audioCodec} → AAC`);
	});

	test("re-encodes TrueHD audio even when it starts with the video", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: "hevc", audioCodec: "truehd", audioChannels: 8, audioStartOffsetSeconds: 0 },
			ac3Client("truehd"),
		);

		expect(decision).toMatchObject({ mode: "transcode", videoTranscode: false, audioTranscode: true });
	});

	test("re-encodes AC3 audio whose start could not be probed", () => {
		const decision = decidePlaybackMode({ videoCodec: "hevc", audioCodec: "ac3", audioChannels: 6 }, ac3Client("ac3"));

		expect(decision).toMatchObject({ mode: "transcode", videoTranscode: false, audioTranscode: true });
	});

	test("transcodes MP2 audio for a client that claims only mp3", () => {
		expect(
			decidePlaybackMode({ videoCodec: "h264", audioCodec: "mp2" }, { videoCodecs: ["h264"], audioCodecs: ["mp3", "aac"] }),
		).toMatchObject({
			mode: "transcode",
			videoTranscode: false,
			audioTranscode: true,
		});
	});

	test("copies MP2 audio for a client that claims mp2", () => {
		expect(decidePlaybackMode({ videoCodec: "h264", audioCodec: "mp2" }, { videoCodecs: ["h264"], audioCodecs: ["mp2"] })).toMatchObject({
			audioTranscode: false,
		});
	});

	test("transcodes only audio when audio codec is incompatible", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: "h264", audioCodec: "eac3", audioChannels: 6 },
			{ videoCodecs: ["h264"], audioCodecs: ["aac"] },
			1,
		);

		expect(decision).toMatchObject({ mode: "transcode", videoTranscode: false, audioTranscode: true, audioChannels: 6 });
	});

	test("direct-streams compatible file when bitrate is within acceptable bounds", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: "h264", audioCodec: "aac", bitRate: 4_000_000 },
			{ videoCodecs: ["h264"], audioCodecs: ["aac"] },
		);
		expect(decision.mode).toBe("direct-stream");
		expect(decision.videoTranscode).toBe(false);
	});

	test("forces transcode with tone-mapping for HDR10 despite h265-10bit capability", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: "h265", audioCodec: "aac", videoPixelFormat: "yuv420p10le", videoColorTransfer: "smpte2084" },
			{ videoCodecs: ["h265", "h265-10bit"], audioCodecs: ["aac"] },
		);
		expect(decision).toMatchObject({
			mode: "transcode",
			videoTranscode: true,
			tonemap: true,
			tonemapTransfer: "smpte2084",
		});
		expect(decision.reason).toContain("HDR10");
		expect(decision.reason).toContain("tone-mapped to SDR");
	});

	test("labels HLG and Dolby Vision sources correctly", () => {
		const hlg = decidePlaybackMode(
			{ videoCodec: "h265", audioCodec: "aac", videoColorTransfer: "arib-std-b67" },
			{ videoCodecs: ["h265", "h265-10bit"], audioCodecs: ["aac"] },
		);
		expect(hlg).toMatchObject({ videoTranscode: true, tonemap: true });
		expect(hlg.reason).toContain("HLG");

		const dv = decidePlaybackMode(
			{ videoCodec: "h265", audioCodec: "aac", videoPixelFormat: "yuv420p10le", doviProfile: 8 },
			{ videoCodecs: ["h265", "h265-10bit"], audioCodecs: ["aac"] },
		);
		expect(dv).toMatchObject({ videoTranscode: true, tonemap: true, tonemapTransfer: "smpte2084" });
		expect(dv.reason).toContain("DV8");
	});

	test("keeps 10-bit SDR content on the direct-stream path", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: "h265", audioCodec: "aac", videoPixelFormat: "yuv420p10le" },
			{ videoCodecs: ["h265", "h265-10bit"], audioCodecs: ["aac"] },
		);
		expect(decision.mode).toBe("direct-stream");
		expect(decision.tonemap).toBeUndefined();
	});
});

test("transcodes HDR10 (tonemap) when the client reports no HDR render path", () => {
	const decision = decidePlaybackMode(
		{ videoCodec: "hevc", audioCodec: "aac", videoPixelFormat: "yuv420p10le", videoColorTransfer: "smpte2084" },
		{ videoCodecs: ["h265", "h265-10bit"], audioCodecs: ["aac"] },
	);
	expect(decision).toMatchObject({ mode: "transcode", videoTranscode: true, tonemap: true });
	expect(decision.reasons?.video.code).toBe("video.transcode_hdr");
});

test("says so when no HDR tone-mapping filter is usable", () => {
	const decision = decidePlaybackMode(
		{ videoCodec: "hevc", audioCodec: "aac", videoPixelFormat: "yuv420p10le", videoColorTransfer: "smpte2084" },
		{ videoCodecs: ["h265", "h265-10bit"], audioCodecs: ["aac"] },
		undefined,
		{ toneMapAvailable: false },
	);
	expect(decision).toMatchObject({ mode: "transcode", tonemap: false, tonemapTransfer: null });
	expect(decision.reason).toContain("no tone-mapping available");
	expect(decision.reasons?.video.params).toMatchObject({ toneMapped: false });
});

test("does not claim tone-mapping when only the audio of an HDR source is transcoded", () => {
	const decision = decidePlaybackMode(
		{ videoCodec: "hevc", audioCodec: "ac3", videoPixelFormat: "yuv420p10le", videoColorTransfer: "smpte2084" },
		{ videoCodecs: ["h265", "h265-10bit"], audioCodecs: ["aac"], hdrTransfers: ["smpte2084"] },
	);
	expect(decision).toMatchObject({ mode: "transcode", videoTranscode: false, audioTranscode: true, tonemap: false });
	expect(decision.tonemapTransfer).toBeNull();
});

test("passthrough HDR10 to a client that probes smpte2084", () => {
	const decision = decidePlaybackMode(
		{ videoCodec: "hevc", audioCodec: "aac", videoPixelFormat: "yuv420p10le", videoColorTransfer: "smpte2084" },
		{ videoCodecs: ["h265", "h265-10bit"], audioCodecs: ["aac"], hdrTransfers: ["smpte2084"] },
	);
	expect(decision).toMatchObject({ mode: "direct-stream", videoTranscode: false, hdrPassthrough: true });
	expect(decision.tonemap).toBeUndefined();
	expect(decision.reasons?.video.code).toBe("video.copy_hdr");
});

test("passthrough HLG via the hlg probe", () => {
	const decision = decidePlaybackMode(
		{ videoCodec: "hevc", audioCodec: "aac", videoPixelFormat: "yuv420p10le", videoColorTransfer: "arib-std-b67" },
		{ videoCodecs: ["h265", "h265-10bit"], audioCodecs: ["aac"], hdrTransfers: ["smpte2084", "arib-std-b67"] },
	);
	expect(decision).toMatchObject({ mode: "direct-stream", hdrPassthrough: true });
});

test("keeps transcoding DV profile 5 even when the client reports HDR support", () => {
	const decision = decidePlaybackMode(
		{ videoCodec: "hevc", audioCodec: "aac", videoPixelFormat: "yuv420p10le", doviProfile: 5 },
		{ videoCodecs: ["h265", "h265-10bit"], audioCodecs: ["aac"], hdrTransfers: ["smpte2084"] },
	);
	expect(decision).toMatchObject({ mode: "transcode", videoTranscode: true, tonemap: true });
});

test("passthrough DV profile 8 via its HDR10 base layer", () => {
	const decision = decidePlaybackMode(
		{ videoCodec: "hevc", audioCodec: "aac", videoPixelFormat: "yuv420p10le", doviProfile: 8 },
		{ videoCodecs: ["h265", "h265-10bit"], audioCodecs: ["aac"], hdrTransfers: ["smpte2084"] },
	);
	expect(decision).toMatchObject({ mode: "direct-stream", hdrPassthrough: true });
});

test("passthrough HDR10 to a client that probes the transfer without a separate 10-bit capability", () => {
	const decision = decidePlaybackMode(
		{ videoCodec: "hevc", audioCodec: "aac", videoPixelFormat: "yuv420p10le", videoColorTransfer: "smpte2084" },
		{ videoCodecs: ["h265"], audioCodecs: ["aac"], hdrTransfers: ["smpte2084"] },
	);
	expect(decision).toMatchObject({ mode: "direct-stream", hdrPassthrough: true });
	expect(decision.reasons?.video.code).toBe("video.copy_hdr");
});

test("passthrough DV profile 8 to a client without a separate 10-bit capability", () => {
	const decision = decidePlaybackMode(
		{ videoCodec: "hevc", audioCodec: "aac", videoPixelFormat: "yuv420p10le", doviProfile: 8 },
		{ videoCodecs: ["h265"], audioCodecs: ["aac"], hdrTransfers: ["smpte2084"] },
	);
	expect(decision).toMatchObject({ mode: "direct-stream", hdrPassthrough: true });
});

test("transcodes 12-bit HDR even when the client probes its transfer", () => {
	const decision = decidePlaybackMode(
		{ videoCodec: "hevc", audioCodec: "aac", videoPixelFormat: "yuv420p12le", videoColorTransfer: "smpte2084" },
		{ videoCodecs: ["h265"], audioCodecs: ["aac"], hdrTransfers: ["smpte2084"] },
	);
	expect(decision).toMatchObject({ mode: "transcode", videoTranscode: true, tonemap: true });
	expect(decision.hdrPassthrough).toBeUndefined();
});

test("a bitrate cap defeats HDR passthrough and keeps the tonemap", () => {
	const decision = decidePlaybackMode(
		{ videoCodec: "hevc", audioCodec: "aac", videoPixelFormat: "yuv420p10le", videoColorTransfer: "smpte2084", bitRate: 40_000_000 },
		{ videoCodecs: ["h265", "h265-10bit"], audioCodecs: ["aac"], hdrTransfers: ["smpte2084"], maxBitrate: 2500 },
	);
	expect(decision).toMatchObject({ mode: "transcode", videoTranscode: true, tonemap: true });
});

describe("video codecs fMP4 cannot carry", () => {
	test("transcodes VP8 even when the client says it decodes VP8", () => {
		const decision = decidePlaybackMode({ videoCodec: "vp8", audioCodec: "opus" }, { videoCodecs: ["h264", "vp8"], audioCodecs: ["opus"] });

		expect(decision).toMatchObject({ mode: "transcode", videoTranscode: true, audioTranscode: false });
	});
});

describe("AAC channel layouts in fMP4", () => {
	test("copies 5.1 AAC but re-encodes 7.1 AAC, which browsers refuse to append", () => {
		const client = { videoCodecs: ["h264"], audioCodecs: ["aac"] };

		expect(decidePlaybackMode({ videoCodec: "h264", audioCodec: "aac", audioChannels: 6 }, client).audioTranscode).toBe(false);
		expect(decidePlaybackMode({ videoCodec: "h264", audioCodec: "aac", audioChannels: 8 }, client).audioTranscode).toBe(true);
	});
});

describe("per-device HDR delivery", () => {
	const hdrFile = {
		videoCodec: "hevc",
		audioCodec: "aac",
		videoPixelFormat: "yuv420p10le",
		videoColorTransfer: "smpte2084",
	};
	const hdrCapable = { videoCodecs: ["h265", "h265-10bit"], audioCodecs: ["aac"], hdrTransfers: ["smpte2084"] };

	test("delivers HDR untouched to a device that probes the source transfer", () => {
		const decision = decidePlaybackMode(hdrFile, hdrCapable);
		expect(decision.hdrStatus).toBe("direct");
		expect(decision.hdrPassthrough).toBe(true);
		expect(decision.reasons?.video.params).toMatchObject({ hdrStatus: "direct", hdr: "HDR10" });
	});

	test("tone-maps HDR for a device without an HDR render path", () => {
		const decision = decidePlaybackMode(hdrFile, { videoCodecs: ["h265", "h265-10bit"], audioCodecs: ["aac"] });
		expect(decision).toMatchObject({ mode: "transcode", tonemap: true, hdrStatus: "unsupportedDevice" });
		expect(decision.hdrPassthrough).toBeUndefined();
		expect(decision.reasons?.video.params).toMatchObject({ hdrStatus: "unsupportedDevice", toneMapped: true });
	});

	test("tone-maps HDR when the device asks for SDR despite probing HDR support", () => {
		const decision = decidePlaybackMode(hdrFile, hdrCapable, undefined, { forceSdr: true });
		expect(decision).toMatchObject({ mode: "transcode", tonemap: true, hdrStatus: "toneMapped" });
		expect(decision.hdrPassthrough).toBeUndefined();
		expect(decision.reasons?.video.params).toMatchObject({ hdrStatus: "toneMapped", toneMapped: true });
	});

	test("reports unsupportedDevice when neither HDR nor tone mapping is available", () => {
		const decision = decidePlaybackMode(hdrFile, { videoCodecs: ["h265", "h265-10bit"], audioCodecs: ["aac"] }, undefined, {
			toneMapAvailable: false,
		});
		expect(decision).toMatchObject({ tonemap: false, hdrStatus: "unsupportedDevice" });
		expect(decision.reasons?.video.params).toMatchObject({ hdrStatus: "unsupportedDevice", toneMapped: false });
	});

	test("leaves an SDR source untouched with no HDR status claim", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: "h264", audioCodec: "aac", videoPixelFormat: "yuv420p" },
			{ videoCodecs: ["h264"], audioCodecs: ["aac"], hdrTransfers: ["smpte2084"] },
		);
		expect(decision).toMatchObject({ mode: "direct-stream", hdrStatus: "direct" });
		expect(decision.tonemap).toBeUndefined();
		expect(decision.reasons?.video.params).toMatchObject({ hdrStatus: "direct" });
	});
});

describe("audio filter diagnostics", () => {
	test("snapshots the applied filter chain and reason on the decision", () => {
		systemSettingsStore.setRuntimeValue("audio.centerWeightedDownmix", true);
		systemSettingsStore.setRuntimeValue("audio.loudnorm", "on");

		const decision = decidePlaybackMode(
			{ videoCodec: "h264", audioCodec: "ac3", audioChannels: 6 },
			{ videoCodecs: ["h264"], audioCodecs: ["aac"] },
		);

		expect(decision.reasons?.audio.params).toMatchObject({
			audioFilterReason: "center_weighted_downmix+loudnorm",
			audioFilters:
				"aresample=async=1:first_pts=0,pan=stereo|c0=0.707*c0+0.8*c2+0.5*c3+0.354*c4+0.354*c5|c1=0.707*c1+0.8*c2+0.5*c3+0.354*c4+0.354*c5,loudnorm=I=-23:TP=-2:LRA=11",
		});
	});

	test("keeps a copied audio track free of filter diagnostics", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: "h264", audioCodec: "aac", audioChannels: 6 },
			{ videoCodecs: ["h264"], audioCodecs: ["aac"] },
		);

		expect(decision.reasons?.audio.params?.audioFilterReason).toBeUndefined();
		expect(decision.reasons?.audio.params?.audioFilters).toBeUndefined();
	});
});

describe("network quality profiles", () => {
	const file = { videoCodec: "h264", audioCodec: "aac", bitRate: 8_000_000 };
	const capabilities = { videoCodecs: ["h264"], audioCodecs: ["aac"] };

	test("a LAN profile caps the stream at the LAN limit and records the profile", () => {
		const decision = decidePlaybackMode(file, capabilities, undefined, {
			qualityProfile: { name: "lan", bitrateKbps: 6000 },
		});

		expect(decision).toMatchObject({ mode: "transcode", videoBitrateKbps: 6000, qualityProfile: "lan" });
		expect(decision.reasons?.video).toMatchObject({
			code: "video.quality_profile_downgrade",
			params: { profile: "lan", limitKbps: 6000 },
		});
	});

	test("a WAN profile caps the stream at the WAN limit and records the profile", () => {
		const decision = decidePlaybackMode(file, capabilities, undefined, {
			qualityProfile: { name: "wan", bitrateKbps: 2500 },
		});

		expect(decision).toMatchObject({ mode: "transcode", videoBitrateKbps: 2500, qualityProfile: "wan" });
		expect(decision.reasons?.video).toMatchObject({
			code: "video.quality_profile_downgrade",
			params: { profile: "wan", limitKbps: 2500 },
		});
	});

	test("a profile that tightens a client-requested bitrate states the downgrade", () => {
		const decision = decidePlaybackMode(file, { ...capabilities, maxBitrate: 4000 }, undefined, {
			qualityProfile: { name: "wan", bitrateKbps: 2500 },
		});

		expect(decision.videoBitrateKbps).toBe(2500);
		expect(decision.reasons?.video.code).toBe("video.quality_profile_downgrade");
	});

	test("an unconfigured profile leaves the quality and reasons unchanged", () => {
		const decision = decidePlaybackMode(file, capabilities, undefined, {
			qualityProfile: { name: "lan", bitrateKbps: 0 },
		});

		expect(decision.mode).toBe("direct-stream");
		expect(decision.videoBitrateKbps).toBeUndefined();
		expect(decision.reasons?.video.code).toBe("video.copy");
		expect(decision.qualityProfile).toBe("lan");
	});

	test("the per-profile bitrate limit still wins over a looser network profile", () => {
		const decision = decidePlaybackMode(file, { ...capabilities, maxBitrate: 2500 }, undefined, {
			qualityProfile: { name: "lan", bitrateKbps: 6000 },
		});

		expect(decision.videoBitrateKbps).toBe(2500);
		expect(decision.reasons?.video.code).toBe("video.transcode");
	});
});

describe("bitrate limit reason code", () => {
	test("a server bitrate cap reports the dedicated code and its limit", () => {
		systemSettingsStore.setRuntimeValue("stream.maxPerStreamBandwidthKbps", 2500);

		const decision = decidePlaybackMode(
			{ videoCodec: "h264", audioCodec: "aac", bitRate: 8_000_000 },
			{ videoCodecs: ["h264"], audioCodecs: ["aac"] },
		);

		expect(decision.videoBitrateKbps).toBe(2500);
		expect(decision.reasons?.video.code).toBe("video.bitrate_limit");
		expect(decision.reasons?.video.params).toMatchObject({ bitrateKbps: 2500, limitKbps: 2500 });
	});

	test("a server bitrate cap on HDR content reports the cap instead of an HDR reason", () => {
		systemSettingsStore.setRuntimeValue("stream.maxPerStreamBandwidthKbps", 2500);

		const decision = decidePlaybackMode(
			{
				videoCodec: "hevc",
				audioCodec: "aac",
				videoPixelFormat: "yuv420p10le",
				videoColorTransfer: "smpte2084",
				bitRate: 40_000_000,
			},
			{ videoCodecs: ["h265", "h265-10bit"], audioCodecs: ["aac"], hdrTransfers: ["smpte2084"] },
		);

		expect(decision.reasons?.video.code).toBe("video.bitrate_limit");
		expect(decision.tonemap).toBe(true);
	});

	test("a client-requested bitrate keeps the generic transcode reason", () => {
		const decision = decidePlaybackMode(
			{ videoCodec: "h264", audioCodec: "aac", bitRate: 8_000_000 },
			{ videoCodecs: ["h264"], audioCodecs: ["aac"], maxBitrate: 2500 },
		);

		expect(decision.videoBitrateKbps).toBe(2500);
		expect(decision.reasons?.video.code).toBe("video.transcode");
	});

	test("a network profile downgrade keeps its own reason under a server cap", () => {
		systemSettingsStore.setRuntimeValue("stream.maxPerStreamBandwidthKbps", 6000);

		const decision = decidePlaybackMode(
			{ videoCodec: "h264", audioCodec: "aac", bitRate: 8_000_000 },
			{ videoCodecs: ["h264"], audioCodecs: ["aac"] },
			undefined,
			{ qualityProfile: { name: "wan", bitrateKbps: 2500 } },
		);

		expect(decision.videoBitrateKbps).toBe(2500);
		expect(decision.reasons?.video.code).toBe("video.quality_profile_downgrade");
	});
});
