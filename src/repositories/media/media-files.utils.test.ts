import { describe, expect, test } from "bun:test";

import { parseMediaFileRelations } from "./media-files.utils";

const CANNED_ROW = {
	videoStreams: JSON.stringify([
		{
			mediaFileId: "mf-1",
			index: 0,
			codecName: "h264",
			codecLongName: "H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10",
			profile: "High",
			width: 1920,
			height: 1080,
			pixelFormat: "yuv420p",
			colorRange: "tv",
			colorTransfer: "bt709",
			colorPrimaries: "bt709",
			colorSpace: "bt709",
			doviProfile: null,
			frameRate: "23.976",
			bitRate: 8_000_000,
			language: "und",
			title: "Main",
			isDefault: 1,
			isForced: 0,
		},
	]),
	audioStreams: JSON.stringify([
		{
			mediaFileId: "mf-1",
			index: 0,
			codecName: "aac",
			codecLongName: "AAC (Advanced Audio Coding)",
			channels: 6,
			channelLayout: "5.1(side)",
			sampleRate: 48000,
			bitRate: 384_000,
			language: "eng",
			title: "",
			isDefault: 1,
			isForced: 0,
			isCommentary: 0,
			isVisualImpaired: 0,
		},
	]),
	subtitles: JSON.stringify([
		{
			id: "sub-1",
			mediaFileId: "mf-1",
			language: "eng",
			label: "English",
			format: "ass",
			type: "embedded",
			filePath: null,
			streamIndex: 2,
			isDefault: 1,
			isForced: 0,
			isHearingImpaired: 0,
			machineTranslated: 0,
			foreignPartsOnly: 0,
			fps: null,
			createdAt: 1_700_000_000,
			updatedAt: 1_700_003_600,
		},
	]),
	library: JSON.stringify({
		id: "lib-1",
		name: "Movies",
		type: "movies",
		createdAt: 1_690_000_000,
		updatedAt: 1_690_000_600,
	}),
};

const EXPECTED_RELATIONS = {
	videoStreams: [
		{
			mediaFileId: "mf-1",
			index: 0,
			codecName: "h264",
			codecLongName: "H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10",
			profile: "High",
			width: 1920,
			height: 1080,
			pixelFormat: "yuv420p",
			colorRange: "tv",
			colorTransfer: "bt709",
			colorPrimaries: "bt709",
			colorSpace: "bt709",
			doviProfile: null,
			frameRate: "23.976",
			bitRate: 8_000_000,
			language: "und",
			title: "Main",
			isDefault: true,
			isForced: false,
		},
	],
	audioStreams: [
		{
			mediaFileId: "mf-1",
			index: 0,
			codecName: "aac",
			codecLongName: "AAC (Advanced Audio Coding)",
			channels: 6,
			channelLayout: "5.1(side)",
			sampleRate: 48000,
			bitRate: 384_000,
			language: "eng",
			title: "",
			isDefault: true,
			isForced: false,
			isCommentary: false,
			isVisualImpaired: false,
		},
	],
	subtitles: [
		{
			id: "sub-1",
			mediaFileId: "mf-1",
			language: "eng",
			label: "English",
			format: "ass",
			type: "embedded" as const,
			filePath: null,
			streamIndex: 2,
			isDefault: true,
			isForced: false,
			isHearingImpaired: false,
			machineTranslated: false,
			foreignPartsOnly: false,
			fps: null,
			createdAt: new Date(1_700_000_000_000),
			updatedAt: new Date(1_700_003_600_000),
		},
	],
	library: {
		id: "lib-1",
		name: "Movies",
		type: "movies" as const,
		createdAt: "2023-07-22T04:26:40.000Z",
		updatedAt: "2023-07-22T04:36:40.000Z",
	},
};

describe("parseMediaFileRelations", () => {
	test("revives a canned relation bundle into stream rows and its library", () => {
		const result = parseMediaFileRelations({ id: "mf-1", libraryId: "lib-1" }, CANNED_ROW);

		expect(result).toEqual(EXPECTED_RELATIONS);
	});

	test("returns undefined when the library payload is missing", () => {
		const result = parseMediaFileRelations(
			{ id: "mf-1", libraryId: "lib-gone" },
			{ videoStreams: "[]", audioStreams: "[]", subtitles: "[]", library: null },
		);

		expect(result).toBeUndefined();
	});
});
